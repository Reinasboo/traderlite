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
  const handlerStartedAt = Date.now();
  const approvedAccount = findApprovedAccount(config, message.sender);

  if (!approvedAccount) {
    db.logEvent("skipped", { messageId: message.id, reason: "sender_not_approved" });
    return;
  }

  const tokens = detectTokens(message.text);
  const parsedAt = Date.now();
  if (tokens.length === 0) {
    db.logEvent("skipped", {
      messageId: message.id,
      reason: "no_contract_detected",
      latencyMs: parsedAt - message.receivedAt,
      parseMs: parsedAt - handlerStartedAt
    });
    return;
  }

  const profile = profileForAccount(config, approvedAccount);

  for (const token of tokens) {
    const reason = rejectionReason(config, token);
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

    const reserveStartedAt = Date.now();
    if (!db.reserveToken(token, message.id)) {
      db.recordTrade(intent, "duplicate", undefined, "Token already reserved or bought before.");
      db.logEvent("duplicate", { token, messageId: message.id });
      continue;
    }
    const reservedAt = Date.now();

    const delayMs = resolveDelay(profile.delay_ms);
    await sleep(delayMs);

    try {
      const executionStartedAt = Date.now();
      logger.info({ token, delayMs, latencyMs: executionStartedAt - message.receivedAt }, "gmgn execution starting");
      const result = await gmgn.buy(intent);
      const executionFinishedAt = Date.now();
      const entryPrice = result.fillPriceUsd ?? (await gmgn.tokenSnapshot(token.chain, token.contract))?.priceUsd ?? (config.gmgn.dry_run ? 1 : undefined);
      db.recordTrade(intent, "bought", result.txHash);
      db.markTokenReservation(token, "bought", result.txHash);

      if (!entryPrice) {
        db.logEvent("position_open_failed", { token, reason: "missing_entry_price", txHash: result.txHash });
        continue;
      }

      const positionId = db.openPosition(intent, entryPrice, result.txHash);
      db.logEvent("trade_executed", {
        token,
        positionId,
        txHash: result.txHash,
        stdout: result.stdout,
        latencyMs: executionStartedAt - message.receivedAt,
        parseMs: parsedAt - handlerStartedAt,
        reserveMs: reservedAt - reserveStartedAt,
        preExecutionMs: executionStartedAt - message.receivedAt,
        gmgnMs: executionFinishedAt - executionStartedAt
      });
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
