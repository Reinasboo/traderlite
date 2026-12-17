import type { AppConfig } from "../config.js";
import type { ExitReason, MarketSnapshot, Position } from "../domain.js";

export interface ExitDecision {
  reason: ExitReason;
  sellPct: number;
  note: string;
}

export function evaluateExit(position: Position, market: MarketSnapshot, config: AppConfig): ExitDecision | null {
  const strategy = position.exitStrategy ?? config.trade.exit_strategy;
  const multiple = market.priceUsd / position.entryPriceUsd;
  const pnlPct = (multiple - 1) * 100;
  const peakPrice = Math.max(position.peakPriceUsd, market.priceUsd);
  const drawdownFromPeakPct = ((market.priceUsd - peakPrice) / peakPrice) * 100;

  if (pnlPct <= strategy.stop_loss_pct) {
    return {
      reason: "stop_loss",
      sellPct: 100,
      note: `Stop loss hit at ${pnlPct.toFixed(2)}%.`
    };
  }

  if (!position.firstTargetTaken && multiple >= strategy.first_take_profit_multiple) {
    return {
      reason: "first_take_profit",
      sellPct: strategy.take_profit_sell_pct,
      note: `First take profit hit at ${multiple.toFixed(2)}x.`
    };
  }

  if (strategy.second_take_profit_multiple && !position.secondTargetTaken && multiple >= strategy.second_take_profit_multiple) {
    return {
      reason: "second_take_profit",
      sellPct: strategy.second_take_profit_sell_pct ?? strategy.take_profit_sell_pct,
      note: `Second take profit hit at ${multiple.toFixed(2)}x.`
    };
  }

  if (strategy.trailing_stop_enabled && position.trailingActive && drawdownFromPeakPct <= strategy.trailing_drawdown_pct) {
    return {
      reason: "trailing_stop",
      sellPct: 100,
      note: `Trailing stop hit after ${drawdownFromPeakPct.toFixed(2)}% drawdown from peak.`
    };
  }

  if (
    !position.momentumTaken &&
    strategy.momentum_take_profit_enabled &&
    position.firstTargetTaken &&
    multiple >= strategy.momentum_min_multiple &&
    market.priceChange5mPct !== undefined &&
    market.priceChange5mPct <= strategy.momentum_negative_change_5m_pct
  ) {
    return {
      reason: "momentum_take_profit",
      sellPct: strategy.take_profit_sell_pct,
      note: `Momentum faded at ${multiple.toFixed(2)}x with 5m change ${market.priceChange5mPct.toFixed(2)}%.`
    };
  }

  return null;
}
