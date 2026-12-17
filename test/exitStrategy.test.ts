import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import type { MarketSnapshot, Position } from "../src/domain.js";
import { evaluateExit } from "../src/strategy/exitStrategy.js";

const config = {
  trade: {
    exit_strategy: {
      stop_loss_pct: -60,
      first_take_profit_multiple: 5,
      second_take_profit_multiple: 7,
      take_profit_sell_pct: 50,
      trailing_stop_enabled: true,
      trailing_drawdown_pct: -50,
      momentum_take_profit_enabled: true,
      momentum_min_multiple: 5,
      momentum_negative_change_5m_pct: -15
    }
  }
} as AppConfig;

function position(overrides: Partial<Position> = {}): Position {
  return {
    id: 1,
    chain: "solana",
    contract: "token",
    entryPriceUsd: 1,
    currentPriceUsd: 1,
    peakPriceUsd: 1,
    amount: "1 SOL",
    remainingPct: 100,
    status: "open",
    pnlPct: 0,
    realizedPnlPct: 0,
    firstTargetTaken: false,
    secondTargetTaken: false,
    trailingActive: false,
    openedAt: Date.now(),
    ...overrides
  };
}

function market(priceUsd: number, priceChange5mPct?: number): MarketSnapshot {
  return {
    chain: "solana",
    contract: "token",
    priceUsd,
    priceChange5mPct,
    sampledAt: Date.now()
  };
}

describe("evaluateExit", () => {
  it("stops out at -60%", () => {
    expect(evaluateExit(position(), market(0.4), config)?.reason).toBe("stop_loss");
  });

  it("takes first profit at 5x", () => {
    const decision = evaluateExit(position(), market(5), config);
    expect(decision).toMatchObject({ reason: "first_take_profit", sellPct: 50 });
  });

  it("takes second profit at 7x after first take profit", () => {
    const decision = evaluateExit(position({ firstTargetTaken: true, trailingActive: true, remainingPct: 50 }), market(7), config);
    expect(decision).toMatchObject({ reason: "second_take_profit", sellPct: 50 });
  });

  it("trails from the post-5x peak", () => {
    const decision = evaluateExit(position({ firstTargetTaken: true, trailingActive: true, peakPriceUsd: 12, remainingPct: 50 }), market(6), config);
    expect(decision).toMatchObject({ reason: "trailing_stop", sellPct: 100 });
  });

  it("does not momentum take profit below 5x", () => {
    expect(evaluateExit(position({ firstTargetTaken: true, trailingActive: true }), market(4.5, -50), config)).toBeNull();
  });

  it("uses position-scoped single take profit and stop loss rules", () => {
    const scoped = position({
      exitStrategy: {
        ...config.trade.exit_strategy,
        stop_loss_pct: -50,
        first_take_profit_multiple: 20,
        second_take_profit_multiple: null,
        take_profit_sell_pct: 70,
        trailing_stop_enabled: false,
        momentum_take_profit_enabled: false
      }
    });

    expect(evaluateExit(scoped, market(0.5), config)?.reason).toBe("stop_loss");
    expect(evaluateExit(scoped, market(10), config)).toBeNull();
    expect(evaluateExit(scoped, market(20), config)).toMatchObject({ reason: "first_take_profit", sellPct: 70 });
    expect(evaluateExit(position({ ...scoped, firstTargetTaken: true, trailingActive: true, remainingPct: 30, peakPriceUsd: 40 }), market(20), config)).toBeNull();
  });
});
