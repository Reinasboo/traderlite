import pino from "pino";
import type { AppConfig } from "../config.js";
import type { Position } from "../domain.js";
import { GmgnExecutor } from "../execution/gmgn.js";
import { TelegramNotifier } from "../notifications/telegramNotifier.js";
import { evaluateExit } from "../strategy/exitStrategy.js";
import { TraderDatabase } from "../store/database.js";
import { isManuallyClosed, manualCloseSellPct } from "./manualClose.js";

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
  const run = async () => {
    const positions = db.openPositions();
    await Promise.allSettled(positions.map((position) => evaluatePosition(config, db, gmgn, logger, notifier, activeExits, nextExitAttemptAt, position)));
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
  activeExits: Set<number>,
  nextExitAttemptAt: Map<number, number>,
  position: Position
): Promise<void> {
  if (activeExits.has(position.id)) {
    return;
  }

  const currentBalance = await gmgn.tokenBalance(position.chain, position.contract).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
  if (isManuallyClosed(currentBalance)) {
    const marketForClose = await gmgn.tokenSnapshot(position.chain, position.contract).catch(() => null);
    const refreshed = marketForClose
      ? { ...position, currentPriceUsd: marketForClose.priceUsd, peakPriceUsd: Math.max(position.peakPriceUsd, marketForClose.priceUsd), pnlPct: ((marketForClose.priceUsd - position.entryPriceUsd) / position.entryPriceUsd) * 100 }
      : position;
    db.recordExit(refreshed, "manual_close", manualCloseSellPct(refreshed));
    db.logEvent("manual_close_detected", { positionId: position.id, token: position.contract, tokenBalance: currentBalance });
    await notifier.send("Manual Close Detected", {
      position: position.id,
      token: position.contract,
      remaining_pct: refreshed.remainingPct,
      pnl_pct: refreshed.pnlPct.toFixed(2)
    });
    return;
  }

  const market = await gmgn.tokenSnapshot(position.chain, position.contract);
  if (!market) {
    db.logEvent("price_snapshot_missing", { positionId: position.id, contract: position.contract });
    return;
  }

  db.updateMarketSnapshot(position, market);
  const refreshed = { ...position, currentPriceUsd: market.priceUsd, peakPriceUsd: Math.max(position.peakPriceUsd, market.priceUsd), pnlPct: ((market.priceUsd - position.entryPriceUsd) / position.entryPriceUsd) * 100 };
  const decision = evaluateExit(refreshed, market, config);

  if (!decision) {
    return;
  }

  const retryAt = nextExitAttemptAt.get(position.id) ?? 0;
  if (Date.now() < retryAt) {
    db.logEvent("exit_retry_delayed", { positionId: position.id, reason: decision.reason, retryAt });
    return;
  }

  activeExits.add(position.id);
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
    const finishedAt = Date.now();
    const tokenBalance = await gmgn.tokenBalance(position.chain, position.contract).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
    db.recordExit(refreshed, decision.reason, decision.sellPct, result.txHash);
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
    db.recordExit(refreshed, decision.reason, decision.sellPct, undefined, message);
    db.logEvent("exit_failed", { positionId: position.id, reason: decision.reason, error: message });
    nextExitAttemptAt.set(position.id, Date.now() + EXIT_FAILURE_RETRY_COOLDOWN_MS);
    await notifier.send("Exit Failed", { position: position.id, token: position.contract, reason: decision.reason, error: message });
    logger.error({ positionId: position.id, error: message }, "exit failed");
  } finally {
    activeExits.delete(position.id);
  }
}
