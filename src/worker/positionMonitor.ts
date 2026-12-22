import pino from "pino";
import type { AppConfig } from "../config.js";
import type { Position } from "../domain.js";
import { GmgnExecutor, UncertainOrderError } from "../execution/gmgn.js";
import { TelegramNotifier } from "../notifications/telegramNotifier.js";
import { evaluateExit } from "../strategy/exitStrategy.js";
import { TraderDatabase } from "../store/database.js";
import { extractTokenBalance } from "./manualClose.js";

const EXIT_FAILURE_RETRY_COOLDOWN_MS = 30_000;

export function startPositionMonitor(
  config: AppConfig,
  db: TraderDatabase,
  gmgn: GmgnExecutor,
  logger: pino.Logger,
  notifier: TelegramNotifier
): NodeJS.Timeout {
  const activeExits = new Set<number>();
  const nextExitAttemptAt = new Map<number, number>();
  const run = () => {
    const positions = db.openPositions();
    for (const position of positions) {
      if (activeExits.has(position.id)) continue;
      activeExits.add(position.id);
      void evaluatePosition(config, db, gmgn, logger, notifier, nextExitAttemptAt, position)
        .catch(error => logger.error({ positionId: position.id, error: String(error) }, "position check failed"))
        .finally(() => activeExits.delete(position.id));
    }
  };

  void run();
  return setInterval(() => {
    void run();
  }, config.trade.exit_monitor_interval_ms);
}

async function evaluatePosition(
  config: AppConfig,
  db: TraderDatabase,
  gmgn: GmgnExecutor,
  logger: pino.Logger,
  notifier: TelegramNotifier,
  nextExitAttemptAt: Map<number, number>,
  position: Position
): Promise<void> {
  if (position.wallet && position.wallet !== gmgn.wallet(position.chain)) {
    logger.error({ positionId: position.id }, "configured wallet changed, skipping position");
    return;
  }
  if (config.gmgn.dry_run && !config.gmgn.dry_run_market_data) return;
  const direct = config.jupiter?.enabled && position.chain === "solana" && !config.gmgn.dry_run;
  const [balance, market] = await Promise.all([
    config.gmgn.dry_run ? undefined : direct ? gmgn.verifyBalance(position.chain, position.contract, undefined)
      : gmgn.tokenBalance(position.chain, position.contract).then(extractTokenBalance).catch(() => undefined),
    gmgn.tokenSnapshot(position.chain, position.contract).catch(() => null)
  ]);
  const tracked = position.tokenQuantity && position.tokenQuantity * position.remainingPct / 100;
  if (!config.gmgn.dry_run && (balance === undefined || balance < 0)) {
    logger.warn({ positionId: position.id }, "wallet balance unavailable");
    return;
  }
  const refreshed = { ...position, currentPriceUsd: market?.priceUsd ?? position.currentPriceUsd };
  if (market) db.updateMarketSnapshot(position, market);
  if (direct && position.exitPending) return;
  if (direct && !position.nativeExits && balance !== undefined && (balance === 0 || (tracked && balance < tracked * (1 - 1e-8)))) {
    if (!position.walletReview) db.walletReview(position.id, balance === 0 ? "Wallet empty · P&L pending" : "Balance reduced · P&L pending");
    return;
  }
  if (position.walletReview && balance !== undefined) db.walletReview(position.id, null);
  if (balance === 0) {
    db.recordExit(refreshed, "manual_close", 100);
    db.logEvent("manual_close_detected", { positionId: position.id, token: position.contract });
    await notifier.send("Wallet Position Closed", { position: position.id, token: position.contract });
    return;
  }
  if (position.exitPending) return;
  if (balance !== undefined && position.tokenQuantity) {
    const expected = position.tokenQuantity * position.remainingPct / 100;
    if (balance < expected * (1 - 1e-8)) {
      const sold = 100 * (1 - balance / expected);
      db.recordExit(refreshed, "external_sell", sold);
      db.logEvent("external_sell", { positionId: position.id, balance, sold });
      return;
    }
    if (balance > expected * (1 + 1e-8)) {
      logger.warn({ positionId: position.id }, "balance exceeds tracked position, skipping wallet-wide sell");
      return;
    }
  }
  // Legacy rows predate persisted ownership. Respect the configured owner for those rows.
  if (position.nativeExits ?? (!config.gmgn.dry_run && config.gmgn.attach_exit_orders)) return;
  if (!market) {
    db.logEvent("price_snapshot_missing", { positionId: position.id, contract: position.contract });
    return;
  }

  refreshed.pnlPct = (market.priceUsd / position.entryPriceUsd - 1) * 100;
  const decision = evaluateExit(refreshed, market, config);

  if (!decision) {
    return;
  }

  const retryAt = nextExitAttemptAt.get(position.id) ?? 0;
  if (Date.now() < retryAt) {
    db.logEvent("exit_retry_delayed", { positionId: position.id, reason: decision.reason, retryAt });
    return;
  }

  if (!db.claimExit(position)) return;
  let submitted = false;
  let persisted = false;
  try {
    const startedAt = Date.now();
    db.logEvent("exit_execution_started", {
      positionId: position.id,
      reason: decision.reason,
      sellPct: decision.sellPct,
      note: decision.note
    });
    void notifier.send("Exit Submission Started", {
      position: position.id,
      token: position.contract,
      reason: decision.reason,
      sell_pct: decision.sellPct,
      pnl_pct: refreshed.pnlPct.toFixed(2)
    });
    const result = await gmgn.sell(refreshed, decision.sellPct, decision.reason);
    submitted = true;
    const finishedAt = Date.now();
    const tokenBalance = direct ? undefined : await gmgn.tokenBalance(position.chain, position.contract).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
    const filled = result.fillPriceUsd ? { ...refreshed, currentPriceUsd: result.fillPriceUsd } : refreshed;
    db.recordExit(filled, decision.reason, decision.sellPct, result.txHash, undefined, false, Date.now(), direct);
    persisted = true;
    db.logEvent("exit_executed", {
      positionId: position.id,
      reason: decision.reason,
      txHash: result.txHash,
      orderId: result.orderId,
      status: result.status,
      confirmed: result.confirmed,
      receipt: {
        inputAmount: result.inputAmount,
        outputAmount: result.outputAmount,
        outputToken: result.outputToken,
        tokenBalance
      },
      timings: {
        gmgnSubmitAndConfirmMs: finishedAt - startedAt,
        gmgnConfirmationMs: result.confirmationMs
      }
    });
    nextExitAttemptAt.delete(position.id);
    await notifier.send("Exit Confirmed", {
      position: position.id,
      token: position.contract,
      reason: decision.reason,
      sell_pct: decision.sellPct,
      tx: result.txHash,
      order: result.orderId
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (persisted) throw error;
    const uncertain = submitted || error instanceof UncertainOrderError;
    db.recordExit(refreshed, decision.reason, decision.sellPct, undefined, message, uncertain);
    db.logEvent("exit_failed", { positionId: position.id, reason: decision.reason, error: message });
    nextExitAttemptAt.set(position.id, Date.now() + EXIT_FAILURE_RETRY_COOLDOWN_MS);
    await notifier.send(uncertain ? "Exit Needs Review" : "Exit Failed", { position: position.id, token: position.contract, reason: decision.reason, error: message });
    logger.error({ positionId: position.id, error: message }, "exit failed");
  }
}
