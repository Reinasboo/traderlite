import pino from "pino";
import type { AppConfig } from "../config.js";
import type { Position } from "../domain.js";
import { GmgnExecutor } from "../execution/gmgn.js";
import { evaluateExit } from "../strategy/exitStrategy.js";
import { TraderDatabase } from "../store/database.js";

export function startPositionMonitor(
  config: AppConfig,
  db: TraderDatabase,
  gmgn: GmgnExecutor,
  logger: pino.Logger
): NodeJS.Timeout {
  const activeExits = new Set<number>();
  const run = async () => {
    const positions = db.openPositions();
    await Promise.allSettled(positions.map((position) => evaluatePosition(config, db, gmgn, logger, activeExits, position)));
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
  activeExits: Set<number>,
  position: Position
): Promise<void> {
  if (activeExits.has(position.id)) {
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

  activeExits.add(position.id);
  try {
    db.logEvent("exit_execution_started", {
      positionId: position.id,
      reason: decision.reason,
      sellPct: decision.sellPct,
      note: decision.note
    });
    const result = await gmgn.sell(refreshed, decision.sellPct, decision.reason);
    db.recordExit(refreshed, decision.reason, decision.sellPct, result.txHash);
    db.logEvent("exit_executed", { positionId: position.id, reason: decision.reason, txHash: result.txHash });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    db.recordExit(refreshed, decision.reason, decision.sellPct, undefined, message);
    db.logEvent("exit_failed", { positionId: position.id, reason: decision.reason, error: message });
    logger.error({ positionId: position.id, error: message }, "exit failed");
  } finally {
    activeExits.delete(position.id);
  }
}
