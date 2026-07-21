import pino from "pino";
import { loadConfig, profileForAccount } from "../config.js";
import { GmgnExecutor } from "../execution/gmgn.js";
import { detectTokens } from "../parser/tokenDetector.js";
import { TraderDatabase } from "../store/database.js";
import { findApprovedAccount } from "./accounts.js";
import { resolveDelay, sleep } from "./delay.js";
import { rejectionReason } from "./risk.js";
import { startTelegramListener } from "./telegram.js";
import { startPositionMonitor } from "./positionMonitor.js";

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
const config = loadConfig();
const db = new TraderDatabase(config.database.path);
const gmgn = new GmgnExecutor({
  path: config.gmgn.path,
  dryRun: config.gmgn.dry_run,
  walletAddress: config.gmgn.wallet_address,
  apiKeyEnv: config.gmgn.api_key_env,
  privateKeyEnv: config.gmgn.private_key_env
});

logger.info({ groups: config.telegram.groups.length, approvedAccounts: config.approved_accounts.length }, "starting telegram alpha copy trader");
startPositionMonitor(config, db, gmgn, logger);

const client = await startTelegramListener(config, async (message) => {
  const approvedAccount = findApprovedAccount(config, message.sender);
  db.logEvent("message_received", { messageId: message.id, sender: message.sender, latencyMs: Date.now() - message.receivedAt });

  if (!approvedAccount) {
    db.logEvent("skipped", { messageId: message.id, reason: "sender_not_approved" });
    return;
  }

  const tokens = detectTokens(message.text);
  if (tokens.length === 0) {
    db.logEvent("skipped", { messageId: message.id, reason: "no_contract_detected" });
    return;
  }

  const profile = profileForAccount(config, approvedAccount);

  for (const token of tokens) {
    const reason = rejectionReason(config, db, token);
    const intent = {
      token,
      trader: message.sender,
      amount: profile.amount,
      slippageBps: profile.slippage_bps,
      priorityFee: profile.priority_fee,
      delayMs: profile.delay_ms,
      messageId: message.id,
      receivedAt: message.receivedAt
    };

    if (reason) {
      db.recordTrade(intent, reason.includes("Duplicate") ? "duplicate" : "rejected", undefined, reason);
      db.logEvent("trade_rejected", { token, reason });
      continue;
    }

    if (!db.reserveToken(token, message.id)) {
      db.recordTrade(intent, "duplicate", undefined, "Token already reserved or bought before.");
      db.logEvent("duplicate", { token, messageId: message.id });
      continue;
    }

    const delayMs = resolveDelay(profile.delay_ms);
    await sleep(delayMs);

    try {
      db.logEvent("gmgn_execution_started", { token, delayMs, latencyMs: Date.now() - message.receivedAt });
      const result = await gmgn.buy(intent);
      const entryPrice = result.fillPriceUsd ?? (await gmgn.tokenSnapshot(token.chain, token.contract))?.priceUsd ?? (config.gmgn.dry_run ? 1 : undefined);
      db.recordTrade(intent, "bought", result.txHash);
      db.markTokenReservation(token, "bought", result.txHash);

      if (!entryPrice) {
        db.logEvent("position_open_failed", { token, reason: "missing_entry_price", txHash: result.txHash });
        continue;
      }

      const positionId = db.openPosition(intent, entryPrice, result.txHash);
      db.logEvent("trade_executed", { token, positionId, txHash: result.txHash, stdout: result.stdout });
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      db.recordTrade(intent, "failed", undefined, messageText);
      db.markTokenReservation(token, "failed", undefined, messageText);
      db.logEvent("trade_failed", { token, error: messageText });
      logger.error({ error: messageText, token }, "trade failed");
    }
  }
});

const me = await client.getMe();
db.logEvent("telegram_connected", {
  account: "username" in me ? me.username : undefined,
  groups: config.telegram.groups.filter((group) => group.enabled).map((group) => group.id),
  dryRun: config.gmgn.dry_run
});
logger.info("telegram listener connected");
