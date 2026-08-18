import pino from "pino";
import { loadConfig, profileForAccount } from "../config.js";
import { GmgnExecutor } from "../execution/gmgn.js";
import { TelegramNotifier } from "../notifications/telegramNotifier.js";
import { detectTokens } from "../parser/tokenDetector.js";
import { TraderDatabase } from "../store/database.js";
import { findApprovedAccount } from "./accounts.js";
import { resolveDelay, sleep } from "./delay.js";
import { rejectionReason } from "./risk.js";
import { readRecentGroupMessages, startTelegramListener } from "./telegram.js";
import { startPositionMonitor } from "./positionMonitor.js";

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
const config = loadConfig();
const db = new TraderDatabase(config.database.path);
const notifier = new TelegramNotifier(config);
const gmgn = new GmgnExecutor({
  path: config.gmgn.path,
  dryRun: config.gmgn.dry_run,
  walletAddress: config.gmgn.wallet_address,
  walletAddresses: config.gmgn.wallet_addresses,
  apiKeyEnv: config.gmgn.api_key_env,
  privateKeyEnv: config.gmgn.private_key_env,
  executionMode: config.gmgn.execution_mode,
  apiHost: config.gmgn.api_host,
  orderPollAttempts: config.gmgn.order_poll_attempts,
  orderPollIntervalMs: config.gmgn.order_poll_interval_ms,
  defaultSlippageBps: config.trade.default_slippage_bps,
  attachExitOrders: config.gmgn.attach_exit_orders,
  exitStrategy: config.trade.exit_strategy
});
let firstLiveTradeObserved = false;
const startupRecoveryMaxAgeMs = Number(process.env.STARTUP_RECOVERY_MAX_AGE_MS ?? 10 * 60 * 1000);

logger.info({ groups: config.telegram.groups.length, approvedAccounts: config.approved_accounts.length }, "starting telegram alpha copy trader");
startPositionMonitor(config, db, gmgn, logger, notifier);

const client = await startTelegramListener(config, async (message) => {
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
    db.logEvent("contract_message_skipped", {
      ...baseDecisionPayload,
      approved: false,
      reason: "sender_not_approved",
      action: "no_trade"
    });
    if (tokens.length > 0) {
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
    const reason = rejectionReason(config, token);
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

    if (reason) {
      db.recordTrade(intent, reason.includes("Duplicate") ? "duplicate" : "rejected", undefined, reason);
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
    if (!db.reserveToken(token, message.id)) {
      db.recordTrade(intent, "duplicate", undefined, "Token already seen before. Duplicate posts are blocked.");
      db.logEvent("contract_message_skipped", {
        ...baseDecisionPayload,
        token,
        approved: true,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        reason: "duplicate_contract",
        action: "duplicate_blocked"
      });
      continue;
    }
    const reservedAt = Date.now();

    const delayMs = resolveDelay(profile.delay_ms);
    await sleep(delayMs);

    try {
      const executionStartedAt = Date.now();
      logger.info({ token, delayMs, latencyMs: executionStartedAt - message.receivedAt }, "gmgn execution starting");
      db.logEvent("trade_submission_started", {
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
      const executionFinishedAt = Date.now();
      const verificationStartedAt = Date.now();
      const tokenBalance = await gmgn.tokenBalance(token.chain, token.contract).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
      const verificationFinishedAt = Date.now();
      const entryPrice = result.fillPriceUsd ?? (await gmgn.tokenSnapshot(token.chain, token.contract))?.priceUsd ?? (config.gmgn.dry_run ? 1 : undefined);
      db.recordTrade(intent, "bought", result.txHash);
      db.markTokenReservation(token, "bought", result.txHash);

      if (!entryPrice) {
        db.logEvent("position_open_failed", { token, reason: "missing_entry_price", txHash: result.txHash });
        await notifier.send("Position Open Failed", { token: token.contract, reason: "missing entry price", tx: result.txHash });
        continue;
      }

      const tokenQuantity = tokenQuantityFromBuyResult(result.outputToken, result.outputAmount, result.outputTokenDecimals, token.contract);
      const positionId = db.openPosition(intent, entryPrice, result.txHash, tokenQuantity);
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
      db.recordTrade(intent, "failed", undefined, messageText);
      db.markTokenReservation(token, "failed", undefined, messageText);
      db.logEvent("trade_failed", {
        token,
        messageId: message.id,
        chatId: message.chatId,
        trader: message.sender,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        error: messageText
      });
      await notifier.send("Trade Failed", { token: token.contract, error: messageText });
      logger.error({ error: messageText, token }, "trade failed");
    }
  }
});

const me = await client.getMe();
notifier.setClient(client);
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

    if (approvedAccount && isRecoverableStartupMessage(message.messageAt, startupRecoveryMaxAgeMs)) {
      await recoverStartupTrade(message, tokens, approvedAccount);
    }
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

function tokenQuantityFromBuyResult(outputToken: string | undefined, outputAmount: string | undefined, outputTokenDecimals: number | undefined, contract: string): number | undefined {
  if (!outputAmount || outputTokenDecimals === undefined || outputToken !== contract) {
    return undefined;
  }

  return Number(outputAmount) / 10 ** outputTokenDecimals;
}

function isRecoverableStartupMessage(messageAt: number | undefined, maxAgeMs: number): boolean {
  return Boolean(messageAt && Date.now() - messageAt <= maxAgeMs);
}

async function recoverStartupTrade(
  message: Awaited<ReturnType<typeof readRecentGroupMessages>>[number],
  tokens: ReturnType<typeof detectTokens>,
  approvedAccount: NonNullable<ReturnType<typeof findApprovedAccount>>
): Promise<void> {
  const profile = profileForAccount(config, approvedAccount);
  db.logEvent("startup_recovery_contract_detected", {
    messageId: message.id,
    chatId: message.chatId,
    sender: message.sender,
    tokens,
    tokenCount: tokens.length,
    matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
    action: "recover_recent_contract",
    messageAt: message.messageAt
  });

  for (const token of tokens) {
    const intent = {
      token,
      trader: message.sender,
      amount: profile.amount,
      slippageBps: profile.slippage_bps,
      priorityFee: profile.priority_fee,
      delayMs: profile.delay_ms,
      exitStrategy: profile.exit_strategy,
      messageId: message.id,
      receivedAt: message.messageAt ?? Date.now()
    };

    const reason = rejectionReason(config, token);
    if (reason) {
      db.recordTrade(intent, reason.includes("Duplicate") ? "duplicate" : "rejected", undefined, reason);
      db.logEvent("contract_message_skipped", {
        messageId: message.id,
        chatId: message.chatId,
        sender: message.sender,
        tokens,
        token,
        tokenCount: tokens.length,
        approved: true,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        reason,
        action: "startup_recovery_rejected",
        messageAt: message.messageAt
      });
      await notifier.send("Trade Rejected", { token: token.contract, reason });
      continue;
    }

    if (!db.reserveToken(token, message.id)) {
      db.recordTrade(intent, "duplicate", undefined, "Token already seen before. Duplicate posts are blocked.");
      db.logEvent("contract_message_skipped", {
        messageId: message.id,
        chatId: message.chatId,
        sender: message.sender,
        tokens,
        token,
        tokenCount: tokens.length,
        approved: true,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        reason: "duplicate_contract",
        action: "startup_recovery_duplicate_blocked",
        messageAt: message.messageAt
      });
      continue;
    }

    try {
      db.logEvent("trade_submission_started", {
        token,
        messageId: message.id,
        chatId: message.chatId,
        trader: message.sender,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        exitStrategy: intent.exitStrategy,
        slippageBps: intent.slippageBps,
        priorityFee: intent.priorityFee,
        recovery: true,
        latencyMs: Date.now() - intent.receivedAt
      });
      void notifier.send("Trade Submission Started", {
        trader: message.sender.username ?? message.sender.telegramId ?? message.sender.displayName,
        token: token.contract,
        amount: intent.amount,
        priority_fee: intent.priorityFee,
        recovery: true,
        latency_ms: Date.now() - intent.receivedAt
      });
      const result = await gmgn.buy(intent);
      const entryPrice = result.fillPriceUsd ?? (await gmgn.tokenSnapshot(token.chain, token.contract))?.priceUsd ?? (config.gmgn.dry_run ? 1 : undefined);
      db.recordTrade(intent, "bought", result.txHash);
      db.markTokenReservation(token, "bought", result.txHash);

      if (!entryPrice) {
        db.logEvent("position_open_failed", { token, messageId: message.id, chatId: message.chatId, reason: "missing_entry_price", txHash: result.txHash, recovery: true });
        await notifier.send("Position Open Failed", { token: token.contract, reason: "missing entry price", tx: result.txHash });
        continue;
      }

      const tokenQuantity = tokenQuantityFromBuyResult(result.outputToken, result.outputAmount, result.outputTokenDecimals, token.contract);
      const positionId = db.openPosition(intent, entryPrice, result.txHash, tokenQuantity);
      db.logEvent("trade_executed", {
        token,
        messageId: message.id,
        chatId: message.chatId,
        trader: message.sender,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        positionId,
        txHash: result.txHash,
        orderId: result.orderId,
        status: result.status,
        confirmed: result.confirmed,
        recovery: true,
        latencyMs: Date.now() - intent.receivedAt
      });
      await notifier.send("Trade Confirmed", {
        trader: message.sender.username ?? message.sender.telegramId ?? message.sender.displayName,
        token: token.contract,
        position: positionId,
        tx: result.txHash,
        order: result.orderId,
        entry_price: entryPrice,
        recovery: true
      });
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      db.recordTrade(intent, "failed", undefined, messageText);
      db.markTokenReservation(token, "failed", undefined, messageText);
      db.logEvent("trade_failed", {
        token,
        messageId: message.id,
        chatId: message.chatId,
        trader: message.sender,
        matchedAccount: approvedAccount.username ?? approvedAccount.telegram_id ?? approvedAccount.display_name,
        error: messageText,
        recovery: true
      });
      await notifier.send("Trade Failed", { token: token.contract, error: messageText, recovery: true });
      logger.error({ error: messageText, token }, "startup recovery trade failed");
    }
  }
}
