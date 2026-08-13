import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { assertGmgnSigningKey, GmgnExecutor, normalizeGmgnPrivateKey } from "../src/execution/gmgn.js";
import type { Position, TradeIntent } from "../src/domain.js";

describe("GmgnExecutor", () => {
  it("returns a confirmed dry-run buy receipt", async () => {
    const gmgn = new GmgnExecutor({
      path: "gmgn-cli",
      dryRun: true,
      walletAddress: "dry-run-wallet",
      apiKeyEnv: "GMGN_API_KEY",
      privateKeyEnv: "GMGN_PRIVATE_KEY",
      executionMode: "cli",
      apiHost: "https://openapi.gmgn.ai",
      orderPollAttempts: 0,
      orderPollIntervalMs: 1,
      defaultSlippageBps: 500,
      attachExitOrders: true,
      exitStrategy: {
        stop_loss_pct: -60,
        first_take_profit_multiple: 5,
        second_take_profit_multiple: 7,
        take_profit_sell_pct: 50,
        trailing_drawdown_pct: -50,
        momentum_take_profit_enabled: true,
        momentum_min_multiple: 5,
        momentum_negative_change_5m_pct: -15
      }
    });

    const intent: TradeIntent = {
      token: {
        chain: "solana",
        contract: "4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump",
        source: "raw",
        original: "4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump"
      },
      trader: { username: "TraderOne" },
      amount: "0.05 SOL",
      slippageBps: 500,
      priorityFee: "0.001 SOL",
      delayMs: 0,
      exitStrategy: {
        stop_loss_pct: -60,
        first_take_profit_multiple: 5,
        second_take_profit_multiple: 7,
        take_profit_sell_pct: 50,
        trailing_drawdown_pct: -50,
        momentum_take_profit_enabled: true,
        momentum_min_multiple: 5,
        momentum_negative_change_5m_pct: -15
      },
      messageId: "1",
      receivedAt: Date.now()
    };

    const result = await gmgn.buy(intent);
    expect(result.confirmed).toBe(true);
    expect(result.status).toBe("dry-run");
    expect(result.stdout).toContain("--priority-fee 0.001");
    expect(result.stdout).toContain("--tip-fee 0.001");
    expect(result.stdout).toContain("--condition-orders");
    expect(result.stdout).toContain("\"price_scale\":\"400\"");
    expect(result.stdout).toContain("\"price_scale\":\"600\"");
    expect(result.stdout).toContain("\"order_type\":\"loss_stop\"");
    expect(result.stdout).toContain("\"order_type\":\"profit_stop_trace\"");
    expect(result.stdout).toContain("--sell-ratio-type hold_amount");
    expect(result.stdout).not.toContain("--yes");
  });

  it("uses intent-scoped strategy for attached exit orders", async () => {
    const gmgn = new GmgnExecutor({
      path: "gmgn-cli",
      dryRun: true,
      walletAddress: "dry-run-wallet",
      apiKeyEnv: "GMGN_API_KEY",
      privateKeyEnv: "GMGN_PRIVATE_KEY",
      executionMode: "cli",
      apiHost: "https://openapi.gmgn.ai",
      orderPollAttempts: 0,
      orderPollIntervalMs: 1,
      defaultSlippageBps: 500,
      attachExitOrders: true,
      exitStrategy: {
        stop_loss_pct: -60,
        first_take_profit_multiple: 5,
        second_take_profit_multiple: 7,
        take_profit_sell_pct: 50,
        trailing_drawdown_pct: -50,
        momentum_take_profit_enabled: true,
        momentum_min_multiple: 5,
        momentum_negative_change_5m_pct: -15
      }
    });

    const result = await gmgn.buy({
      token: {
        chain: "solana",
        contract: "4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump",
        source: "raw",
        original: "4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump"
      },
      trader: { username: "charlieponzu" },
      amount: "0.05 SOL",
      slippageBps: 500,
      priorityFee: "0.001 SOL",
      delayMs: 0,
      exitStrategy: {
        stop_loss_pct: -30,
        first_take_profit_multiple: 20,
        second_take_profit_multiple: 7,
        take_profit_sell_pct: 50,
        trailing_drawdown_pct: -50,
        momentum_take_profit_enabled: true,
        momentum_min_multiple: 5,
        momentum_negative_change_5m_pct: -15
      },
      messageId: "1",
      receivedAt: Date.now()
    });

    expect(result.stdout).toContain("\"price_scale\":\"1900\"");
    expect(result.stdout).toContain("\"price_scale\":\"30\"");
  });

  it("includes slippage on dry-run sell exits", async () => {
    const gmgn = new GmgnExecutor({
      path: "gmgn-cli",
      dryRun: true,
      walletAddress: "dry-run-wallet",
      apiKeyEnv: "GMGN_API_KEY",
      privateKeyEnv: "GMGN_PRIVATE_KEY",
      executionMode: "cli",
      apiHost: "https://openapi.gmgn.ai",
      orderPollAttempts: 0,
      orderPollIntervalMs: 1,
      defaultSlippageBps: 500,
      attachExitOrders: true,
      exitStrategy: {
        stop_loss_pct: -60,
        first_take_profit_multiple: 5,
        second_take_profit_multiple: 7,
        take_profit_sell_pct: 50,
        trailing_drawdown_pct: -50,
        momentum_take_profit_enabled: true,
        momentum_min_multiple: 5,
        momentum_negative_change_5m_pct: -15
      }
    });
    const position: Position = {
      id: 3,
      chain: "solana",
      contract: "4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump",
      entryPriceUsd: 0.001,
      currentPriceUsd: 0.005,
      peakPriceUsd: 0.005,
      amount: "0.05 SOL",
      remainingPct: 100,
      status: "open",
      pnlPct: 400,
      realizedPnlPct: 0,
      tp5Taken: false,
      tp7Taken: false,
      trailingActive: false,
      openedAt: Date.now()
    };

    const result = await gmgn.sell(position, 50, "take_profit_5x");

    expect(result.confirmed).toBe(true);
    expect(result.stdout).toContain("--percent 50");
    expect(result.stdout).toContain("--slippage 5");
  });

  it("rejects missing GMGN signing keys", () => {
    expect(() => assertGmgnSigningKey(""))
      .toThrow(/gmgn-cli config/i);
  });

  it("accepts GMGN CLI generated signing keys", () => {
    expect(() => assertGmgnSigningKey("gmgn_cli_generated_private_key_fixture_do_not_use")).not.toThrow();
  });

  it("normalizes quoted escaped PEM keys copied into hosted env vars", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const railwayValue = `"${pem.replace(/\n/g, "\\n")}"`;
    const normalized = normalizeGmgnPrivateKey(railwayValue);

    expect(normalized).toContain("-----BEGIN PRIVATE KEY-----");
    expect(normalized).not.toMatch(/^"/);
    expect(() => assertGmgnSigningKey(railwayValue)).not.toThrow();
  });
});
