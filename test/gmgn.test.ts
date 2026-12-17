import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { assertGmgnSigningKey, GmgnExecutor, normalizeGmgnPrivateKey } from "../src/execution/gmgn.js";
import type { ExitStrategy, Position, TradeIntent } from "../src/domain.js";

const defaultExitStrategy: ExitStrategy = {
  stop_loss_pct: -60,
  first_take_profit_multiple: 5,
  second_take_profit_multiple: 7,
  take_profit_sell_pct: 50,
  trailing_stop_enabled: true,
  trailing_drawdown_pct: -50,
  momentum_take_profit_enabled: true,
  momentum_min_multiple: 5,
  momentum_negative_change_5m_pct: -15
};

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
      exitStrategy: defaultExitStrategy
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
      exitStrategy: defaultExitStrategy,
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

  it("uses intent-scoped take profit, stop loss, and slippage for attached GMGN orders", async () => {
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
      defaultSlippageBps: 1000,
      attachExitOrders: true,
      exitStrategy: defaultExitStrategy
    });

    const result = await gmgn.buy({
      token: {
        chain: "solana",
        contract: "4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump",
        source: "raw",
        original: "4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump"
      },
      trader: { username: "Charlesponzu", telegramId: "578257989" },
      amount: "0.05 SOL",
      slippageBps: 1000,
      priorityFee: "0.001 SOL",
      delayMs: 0,
      exitStrategy: {
        ...defaultExitStrategy,
        stop_loss_pct: -50,
        first_take_profit_multiple: 20,
        second_take_profit_multiple: null,
        take_profit_sell_pct: 70,
        trailing_stop_enabled: false,
        momentum_take_profit_enabled: false
      },
      messageId: "269882",
      receivedAt: Date.now()
    });

    expect(result.stdout).toContain("--slippage 10");
    expect(result.stdout).toContain("\"price_scale\":\"1900\"");
    expect(result.stdout).toContain("\"sell_ratio\":\"70\"");
    expect(result.stdout).toContain("\"order_type\":\"loss_stop\"");
    expect(result.stdout).toContain("\"price_scale\":\"50\"");
    expect(result.stdout).not.toContain("profit_stop_trace");
    expect(result.stdout).not.toContain("\"price_scale\":\"600\"");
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
      exitStrategy: defaultExitStrategy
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
      firstTargetTaken: false,
      secondTargetTaken: false,
      trailingActive: false,
      openedAt: Date.now()
    };

    const result = await gmgn.sell(position, 50, "first_take_profit");

    expect(result.confirmed).toBe(true);
    expect(result.stdout).toContain("--percent 50");
    expect(result.stdout).toContain("--slippage 5");
  });

  it("uses a chain-specific wallet for EVM swaps instead of rejecting them", async () => {
    const gmgn = new GmgnExecutor({
      path: "gmgn-cli",
      dryRun: true,
      walletAddress: "7YP7ZuRTzumpyJ67ccqrB3pPSCEKkcFP6DQWkyQKg1LN",
      walletAddresses: {
        ethereum: "0x2222222222222222222222222222222222222222"
      },
      apiKeyEnv: "GMGN_API_KEY",
      privateKeyEnv: "GMGN_PRIVATE_KEY",
      executionMode: "cli",
      apiHost: "https://openapi.gmgn.ai",
      orderPollAttempts: 0,
      orderPollIntervalMs: 1,
      defaultSlippageBps: 1000,
      attachExitOrders: true,
      exitStrategy: defaultExitStrategy
    });

    const result = await gmgn.buy({
      token: {
        chain: "ethereum",
        contract: "0x1111111111111111111111111111111111111111",
        source: "raw",
        original: "0x1111111111111111111111111111111111111111"
      },
      trader: { username: "EvmCaller" },
      amount: "0.01 ETH",
      slippageBps: 1000,
      priorityFee: "0.001 SOL",
      delayMs: 0,
      exitStrategy: defaultExitStrategy,
      messageId: "42",
      receivedAt: Date.now()
    });

    expect(result.stdout).toContain("--chain eth");
    expect(result.stdout).toContain("--from 0x2222222222222222222222222222222222222222");
    expect(result.stdout).toContain("--input-token 0x0000000000000000000000000000000000000000");
    expect(result.stdout).toContain("--slippage 10");
    expect(result.stdout).not.toContain("--priority-fee");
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
