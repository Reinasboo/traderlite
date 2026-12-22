import pino from "pino";
import { loadConfig, profileForAccount } from "../config.js";
import { GmgnExecutor, UncertainOrderError } from "../execution/gmgn.js";
import { TelegramNotifier } from "../notifications/telegramNotifier.js";
import { detectTokens } from "../parser/tokenDetector.js";
import { TraderDatabase } from "../store/database.js";
import { findApprovedAccount } from "./accounts.js";
import { resolveDelay, sleep } from "./delay.js";
import { needsMarketCheck, rejectionReason } from "./risk.js";
import { readRecentGroupMessages, startTelegramListener } from "./telegram.js";
import { startPositionMonitor } from "./positionMonitor.js";
import { startReceipts } from "./receipts.js";

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
const config = loadConfig();
const db = new TraderDatabase(config.database.path);
const notifier = new TelegramNotifier(config);
const gmgn = new GmgnExecutor({
  path: config.gmgn.path,
  dryRun: config.gmgn.dry_run,
  dryRunMarketData: config.gmgn.dry_run_market_data,
  walletAddress: config.gmgn.wallet_address,
  walletAddresses: config.gmgn.wallet_addresses,
  apiKeyEnv: config.gmgn.api_key_env,
  privateKeyEnv: config.gmgn.private_key_env,
  executionMode: config.gmgn.execution_mode,
  apiHost: config.gmgn.api_host,
  orderPollAttempts: config.gmgn.order_poll_attempts,
  orderPollIntervalMs: config.gmgn.order_poll_interval_ms,
  defaultSlippageBps: config.trade.default_slippage_bps,
  defaultPriorityFee: config.trade.default_priority_fee,
  attachExitOrders: config.gmgn.attach_exit_orders,
  exitStrategy: config.trade.exit_strategy,
  jupiter: {
    enabled: config.jupiter.enabled,
    apiHost: config.jupiter.api_host,
    apiKeyEnv: config.jupiter.api_key_env,
    rpcUrlEnv: config.jupiter.rpc_url_env,
    privateKeyEnv: config.jupiter.private_key_env,
    dryRun: config.gmgn.dry_run,
    defaultPriorityFee: config.trade.default_priority_fee
  }
});
let firstLiveTradeObserved = false;
const workerStartedAt = Date.now();
const processedLiveMessages = new Set<string>();
const telegramPollIntervalMs = Number(process.env.TELEGRAM_POLL_INTERVAL_MS ?? 10000);
if (!Number.isSafeInteger(telegramPollIntervalMs) || telegramPollIntervalMs < 1000) {
  throw new Error("TELEGRAM_POLL_INTERVAL_MS must be at least 1000");
}

logger.info({ groups: config.telegram.groups.length, approvedAccounts: config.approved_accounts.length,
  solanaRoute: config.jupiter.enabled ? "jupiter" : "gmgn", dryRun: config.gmgn.dry_run,
  marketData: config.gmgn.execution_mode }, "starting telegram alpha copy trader");
startPositionMonitor(config, db, gmgn, logger, notifier);
if (config.jupiter.enabled && !config.gmgn.dry_run && process.env[config.jupiter.rpc_url_env]) {
  startReceipts(db, gmgn.wallet("solana"), process.env[config.jupiter.rpc_url_env]!);
}

const client = await startTelegramListener(config, handleLiveMessage);

async function handleLiveMessage(message: Awaited<ReturnType<typeof readRecentGroupMessages>>[number]): Promise<void> {
  const messageKey = `${message.chatId}:${message.id}`;
  if (processedLiveMessages.has(messageKey)) {
    return;
  }
  processedLiveMessages.add(messageKey);
  if (processedLiveMessages.size > 50000) processedLiveMessages.delete(processedLiveMessages.values().next().value!);

  const handlerStartedAt = Date.now();
  const tokens = detectTokens(message.text);
  const observedPayload = {
    messageId: message.id,
    chatId: message.chatId,
    sender: message.sender,
    textPreview: message.text.slice(0, 160),
    textLength: message.text.length,
    tokenCount: tokens.length,
    messageAt: message.messageAt
  };
  db.recordTelegramMessage(observedPayload);
  db.logEvent("message_observed", observedPayload);
  logger.info({
    messageId: message.id,
    chatId: message.chatId,
    sender: message.sender,
    textPreview: message.text.slice(0, 240),
    textLength: message.text.length,
    tokenCount: tokens.length
  }, "telegram group message observed");
  const approvedAccount = findApprovedAccount(config, message.sender, message.chatId);
  const baseDecisionPayload = {
    messageId: message.id,
    chatId: message.chatId,
    sender: message.sender,
    tokens,
    tokenCount: tokens.length,
    textPreview: message.text.slice(0, 160),
    messageAt: message.messageAt,
    observedAt: handlerStartedAt,
    latencyMs: Date.now() - message.receivedAt
  };

  if (tokens.length > 0) {
    db.logEvent("contract_message_observed", {
      ...baseDecisionPayload,
      approved: Boolean(approvedAccount),
      matchedAccount: approvedAccount ? approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name : undefined
    });
  }

  if (!approvedAccount) {
    if (tokens.length > 0) {
      db.logEvent("contract_message_skipped", {
        ...baseDecisionPayload,
        approved: false,
        reason: "sender_not_approved",
        action: "no_trade"
      });
      logger.warn({ messageId: message.id, chatId: message.chatId, sender: message.sender, tokens }, "token message skipped because sender is not approved");
    }
    return;
  }

  const parsedAt = Date.now();
  if (tokens.length === 0) {
    db.logEvent("message_skipped", {
      messageId: message.id,
      chatId: message.chatId,
      sender: message.sender,
      reason: "no_contract_detected",
      textPreview: message.text.slice(0, 160),
      messageAt: message.messageAt,
      latencyMs: parsedAt - message.receivedAt,
      parseMs: parsedAt - handlerStartedAt
    });
    logger.info({ messageId: message.id, chatId: message.chatId, sender: message.sender }, "approved sender message had no contract detected");
    return;
  }

  const profile = profileForAccount(config, approvedAccount);
  db.logEvent("approved_token_message_detected", {
    ...baseDecisionPayload,
    approved: true,
    matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
    slippageBps: profile.slippage_bps,
    priorityFee: profile.priority_fee,
    exitStrategy: profile.exit_strategy,
    latencyMs: Date.now() - message.receivedAt
  });
  logger.info({
    messageId: message.id,
    chatId: message.chatId,
    sender: message.sender,
    tokens,
    slippageBps: profile.slippage_bps,
    priorityFee: profile.priority_fee,
    exitStrategy: profile.exit_strategy
  }, "approved token message detected");

  for (const token of tokens) {
    const usesJupiter = config.jupiter.enabled && token.chain === "solana";
    const requirePrice = usesJupiter && !config.gmgn.dry_run;
    let priceError = "Missing entry price";
    const market = needsMarketCheck(config.risk) || requirePrice ? await gmgn.tokenSnapshot(token.chain, token.contract).catch(error => {
      if (error instanceof Error && error.message.endsWith("and Jupiter price unavailable")) priceError = error.message;
      return null;
    }) : null;
    const reason = rejectionReason(config, token, profile.amount, market);
    const intent = {
      token,
      trader: message.sender,
      amount: profile.amount,
      slippageBps: profile.slippage_bps,
      priorityFee: profile.priority_fee,
      delayMs: profile.delay_ms,
      exitStrategy: profile.exit_strategy,
      messageId: message.id,
      receivedAt: message.receivedAt
    };

    if (requirePrice && !market) {
      db.recordTrade(intent, "rejected", undefined, priceError);
      db.logEvent("contract_message_skipped", { ...baseDecisionPayload, token, reason: priceError, action: "trade_rejected" });
      continue;
    }
    if (reason) {
      db.recordTrade(intent, "rejected", undefined, reason);
      db.logEvent("contract_message_skipped", {
        ...baseDecisionPayload,
        token,
        approved: true,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        reason,
        action: "trade_rejected"
      });
      await notifier.send("Trade Rejected", { token: token.contract, reason });
      continue;
    }

    const reserveStartedAt = Date.now();
    const blocked = db.reserveEntry(token, message.id, config.risk, config.trade.duplicate_window_seconds);
    if (blocked) {
      const duplicate = blocked === "duplicate";
      db.recordTrade(intent, duplicate ? "duplicate" : "rejected", undefined, blocked);
      void notifier.send(duplicate ? "Duplicate Blocked" : "Trade Rejected", { token: token.contract, reason: blocked });
      db.logEvent("contract_message_skipped", {
        ...baseDecisionPayload,
        token,
        approved: true,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        reason: blocked,
        action: duplicate ? "duplicate_blocked" : "trade_rejected"
      });
      continue;
    }
    const reservedAt = Date.now();

    const delayMs = resolveDelay(profile.delay_ms);
    await sleep(delayMs);

    let confirmed = false;
    let persisted = false;
    try {
      const executionStartedAt = Date.now();
      logger.info({ token, delayMs, latencyMs: executionStartedAt - message.receivedAt }, "gmgn execution starting");
      db.logEvent("trade_submission_started", {
        priceSource: market?.priceSource,
        token,
        messageId: message.id,
        chatId: message.chatId,
        trader: message.sender,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        exitStrategy: intent.exitStrategy,
        slippageBps: intent.slippageBps,
        priorityFee: intent.priorityFee,
        latencyMs: executionStartedAt - message.receivedAt,
        parseMs: parsedAt - handlerStartedAt,
        reserveMs: reservedAt - reserveStartedAt,
        delayMs
      });
      void notifier.send("Trade Submission Started", {
        trader: message.sender.username ?? message.sender.telegramId ?? message.sender.displayName,
        token: token.contract,
        amount: intent.amount,
        priority_fee: intent.priorityFee,
        latency_ms: executionStartedAt - message.receivedAt
      });
      const result = await gmgn.buy(intent);
      confirmed = true;
      const executionFinishedAt = Date.now();
      const verificationStartedAt = Date.now();
      const tokenBalance = usesJupiter ? undefined : await gmgn.tokenBalance(token.chain, token.contract).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
      const entryPrice = result.fillPriceUsd
        ?? (usesJupiter ? market?.priceUsd : undefined)
        ?? (await gmgn.tokenSnapshot(token.chain, token.contract).catch(() => null))?.priceUsd
        ?? market?.priceUsd
        ?? (config.gmgn.dry_run && !config.gmgn.dry_run_market_data ? 1 : undefined);
      const tokenQuantity = tokenQuantityFromBuyResult(result.outputToken, result.outputAmount, result.outputTokenDecimals, token.contract);
      const nativeExits = !config.gmgn.dry_run && Boolean(result.strategyOrderId);
      const positionId = db.transaction(() => {
        db.recordTrade(intent, "bought", result.txHash);
        db.markTokenReservation(token, entryPrice ? "bought" : "unpriced", result.txHash);
        if (!entryPrice) return undefined;
        return db.openPosition(intent, entryPrice, result.txHash, tokenQuantity,
          nativeExits, gmgn.wallet(token.chain));
      });
      persisted = true;
      if (!positionId || !entryPrice) {
        db.logEvent("position_open_failed", { token, reason: "missing_entry_price", txHash: result.txHash });
        await notifier.send("Position Open Failed", { token: token.contract, reason: "missing entry price", tx: result.txHash });
        continue;
      }

      if (!usesJupiter && !config.gmgn.dry_run && config.gmgn.attach_exit_orders && !nativeExits) {
        db.logEvent("native_exits_missing", { positionId, orderId: result.orderId, action: "worker_managed" });
        void notifier.send("No GMGN Strategy ID", { position: positionId, action: "Worker managing exits" });
      }
      const verificationFinishedAt = Date.now();
      const timings = {
        telegramToHandlerMs: handlerStartedAt - message.receivedAt,
        parseMs: parsedAt - handlerStartedAt,
        reserveMs: reservedAt - reserveStartedAt,
        configuredDelayMs: delayMs,
        preExecutionMs: executionStartedAt - message.receivedAt,
        gmgnSubmitAndConfirmMs: executionFinishedAt - executionStartedAt,
        gmgnConfirmationMs: result.confirmationMs,
        verificationMs: verificationFinishedAt - verificationStartedAt,
        totalMs: verificationFinishedAt - message.receivedAt
      };
      db.logEvent("trade_executed", {
        token,
        messageId: message.id,
        chatId: message.chatId,
        trader: message.sender,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        positionId,
        txHash: result.txHash,
        orderId: result.orderId,
        strategyOrderId: result.strategyOrderId,
        status: result.status,
        confirmed: result.confirmed,
        receipt: {
          inputAmount: result.inputAmount,
          outputAmount: result.outputAmount,
          outputTokenDecimals: result.outputTokenDecimals,
          outputToken: result.outputToken,
          tokenBalance
        },
        latencyMs: executionStartedAt - message.receivedAt,
        timings
      });
      db.logEvent("trade_latency", { token, positionId, timings });
      if (!config.gmgn.dry_run && !firstLiveTradeObserved) {
        firstLiveTradeObserved = true;
        db.logEvent("first_live_trade_observed", { token, positionId, txHash: result.txHash, orderId: result.orderId, timings });
      }
      await notifier.send("Trade Confirmed", {
        trader: message.sender.username ?? message.sender.telegramId ?? message.sender.displayName,
        token: token.contract,
        position: positionId,
        tx: result.txHash,
        order: result.orderId,
        entry_price: entryPrice,
        total_ms: timings.totalMs
      });
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      if (persisted) {
        logger.error({ error: messageText, token }, "post-trade reporting failed");
        continue;
      }
      const status = confirmed || error instanceof UncertainOrderError ? "uncertain" : "failed";
      db.transaction(() => {
        db.recordTrade(intent, status, undefined, messageText);
        db.markTokenReservation(token, status, undefined, messageText);
      });
      db.logEvent(status === "failed" ? "trade_failed" : "trade_uncertain", {
        token,
        messageId: message.id,
        chatId: message.chatId,
        trader: message.sender,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        error: messageText
      });
      await notifier.send(status === "failed" ? "Trade Failed" : "Trade Needs Review", { token: token.contract, error: messageText });
      logger.error({ error: messageText, token }, "trade failed");
    }
  }
}

const me = await client.getMe();
notifier.setClient(client);
const heartbeat = () => db.heartbeat(Boolean(client.connected));
heartbeat();
setInterval(heartbeat, 10000).unref();
process.on("exit", () => db.heartbeat(false));
const recentMessages = await readRecentGroupMessages(client, config, Number(process.env.TELEGRAM_FEED_BACKFILL_LIMIT ?? 500));
for (const message of recentMessages) {
  const tokens = detectTokens(message.text);
  const approvedAccount = findApprovedAccount(config, message.sender, message.chatId);
  db.recordTelegramMessage({
    messageId: message.id,
    chatId: message.chatId,
    sender: message.sender,
    textPreview: message.text.slice(0, 240),
    textLength: message.text.length,
    tokenCount: tokens.length,
    messageAt: message.messageAt,
    backfill: true
  });
  if (tokens.length > 0) {
    db.logEvent("history_contract_observed", {
      messageId: message.id,
      chatId: message.chatId,
      sender: message.sender,
      tokens,
      tokenCount: tokens.length,
      approved: Boolean(approvedAccount),
      matchedAccount: approvedAccount ? approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name : undefined,
      action: "history_only_no_trade",
      textPreview: message.text.slice(0, 160),
      messageAt: message.messageAt
    });
  }
}
db.logEvent("telegram_connected", {
  account: "username" in me ? me.username : undefined,
  groups: config.telegram.groups.filter((group) => group.enabled).map((group) => group.id),
  dryRun: config.gmgn.dry_run
});
logger.info({ backfilledMessages: recentMessages.length }, "telegram listener connected");
await notifier.send("Trader Lite Connected", {
  mode: config.gmgn.dry_run ? "dry-run" : "live",
  groups: config.telegram.groups.filter((group) => group.enabled).length,
  approved_accounts: config.approved_accounts.filter((account) => account.enabled).length
});
startLivePolling();

function tokenQuantityFromBuyResult(outputToken: string | undefined, outputAmount: string | undefined, outputTokenDecimals: number | undefined, contract: string): number | undefined {
  if (!outputAmount || outputTokenDecimals === undefined || (contract.startsWith("0x") ? outputToken?.toLowerCase() !== contract : outputToken !== contract)) {
    return undefined;
  }

  const quantity = Number(outputAmount) / 10 ** outputTokenDecimals;
  return Number.isFinite(quantity) && quantity > 0 ? quantity : undefined;
}

function startLivePolling(): void {
  let polling = false;
  setInterval(() => {
    if (polling) return;
    polling = true;
    void pollRecentLiveMessages()
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        db.logEvent("telegram_poll_failed", { error: message });
        logger.error({ error: message }, "telegram live poll failed");
      })
      .finally(() => {
        polling = false;
      });
  }, telegramPollIntervalMs).unref();
  logger.info({ intervalMs: telegramPollIntervalMs }, "telegram live polling fallback started");
}

async function pollRecentLiveMessages(): Promise<void> {
  const messages = await readRecentGroupMessages(client, config, 5);
  for (const message of messages) {
    if (!message.messageAt || message.messageAt < workerStartedAt) {
      continue;
    }
    await handleLiveMessage(message);
  }
}
