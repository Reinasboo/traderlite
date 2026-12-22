import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { loadConfig, profileForAccount } from "../src/config.js";
import { evaluateExit } from "../src/strategy/exitStrategy.js";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { TelegramClient } from "telegram";
import type { AppConfig } from "../src/config.js";
import type { MarketSnapshot, TradeIntent } from "../src/domain.js";
import { TraderDatabase } from "../src/store/database.js";
import { GmgnExecutor, UncertainOrderError } from "../src/execution/gmgn.js";
import { TelegramNotifier } from "../src/notifications/telegramNotifier.js";
import { findApprovedAccount } from "../src/worker/accounts.js";
import { resolveEnabledChats, readRecentGroupMessages } from "../src/worker/telegram.js";
import { nativeUnits, rejectionReason } from "../src/worker/risk.js";
import { startPositionMonitor } from "../src/worker/positionMonitor.js";
import { detectTokens } from "../src/parser/tokenDetector.js";

const strategy = {
  stop_loss_pct: -60, first_take_profit_multiple: 5, second_take_profit_multiple: 7,
  take_profit_sell_pct: 50, trailing_stop_enabled: true, trailing_drawdown_pct: -50,
  momentum_take_profit_enabled: true, momentum_min_multiple: 5, momentum_negative_change_5m_pct: -15
};
const intent: TradeIntent = {
  token: { chain: "solana", contract: "mint", source: "raw", original: "mint" },
  trader: {}, amount: "1 SOL", slippageBps: 125, priorityFee: "0.001 SOL", delayMs: 0,
  exitStrategy: strategy, messageId: "1", receivedAt: 0
};
const config = {
  approved_accounts: [{ telegram_id: "12", username: "alpha", display_name: "Alpha", enabled: true }],
  telegram: { groups: [] }, risk: { blacklist_tokens: [], blacklist_developers: [] },
  gmgn: { dry_run: false, attach_exit_orders: true },
  trade: { exit_monitor_interval_ms: 100, exit_strategy: strategy },
  notifications: { telegram: { enabled: false } }
} as unknown as AppConfig;
const market: MarketSnapshot = { ...intent.token, priceUsd: 5, sampledAt: 0 };
const other = { ...intent.token, contract: "other" };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("trade admission", () => {
  it("requires the pinned Telegram identity even when names match", () => {
    expect(findApprovedAccount(config, { telegramId: "99", username: "alpha", displayName: "Alpha" })).toBeNull();
    expect(findApprovedAccount(config, { telegramId: "12", username: "changed" })).toBeTruthy();
  });

  it("does not read any chat without an allowlist, and verifies polling chat IDs", async () => {
    const getMessages = vi.fn().mockResolvedValue([{ chatId: "-100999" }]);
    const client = { getMessages } as unknown as TelegramClient;
    expect((await resolveEnabledChats(client, config)).size).toBe(0);
    await readRecentGroupMessages(client, config);
    expect(getMessages).not.toHaveBeenCalled();
    const scoped = { ...config, telegram: { ...config.telegram, groups: [{ id: 123, enabled: true }] } };
    expect(await readRecentGroupMessages(client, scoped)).toEqual([]);
    expect(getMessages).toHaveBeenCalledWith("-100123", { limit: 200 });
  });

  it("rejects wrong currencies, invalid syntax, zero and fractional base units", () => {
    for (const value of ["1 SOL", "1", "1 ETH extra", "0 ETH", "0.0000000000000000001 ETH"]) {
      expect(() => nativeUnits(value, "base")).toThrow();
    }
    expect(nativeUnits("0.05 SOL", "solana")).toBe("50000000");
    expect(nativeUnits("1 BNB", "bsc")).toBe("1000000000000000000");
  });

  it("enforces optional checks and rejects missing market facts", () => {
    const strict = { ...config, risk: { ...config.risk, blacklist_developers: ["dev"], min_liquidity: 100, max_market_cap: 200, max_position_size: "1 SOL" } };
    const valid = { ...market, liquidityUsd: 100, marketCapUsd: 200, developer: "other" };
    expect(rejectionReason(strict, intent.token, intent.amount, valid)).toBeNull();
    expect(rejectionReason(strict, intent.token, "1.000000001 SOL", valid)).toBeTruthy();
    for (const changes of [{ liquidityUsd: 99 }, { marketCapUsd: 201 }, { developer: "dev" }, { developer: undefined }]) {
      expect(rejectionReason(strict, intent.token, intent.amount, { ...valid, ...changes })).toBeTruthy();
    }
    expect(rejectionReason(strict, intent.token, intent.amount, null)).toBeTruthy();
  });

  it("handles bad URL encodings and avoids cross-chain duplicates", () => {
    const address = "0x" + "a".repeat(40);
    expect(detectTokens("gmgn.ai/sol/%ZZ")).toEqual([]);
    expect(detectTokens("base gmgn.ai/bsc/token/" + address)).toMatchObject([{ chain: "bsc" }]);
    expect(detectTokens("database " + address)[0].chain).toBe("ethereum");
  });
});

describe("durable state", () => {
  it("migrates an existing ledger and preserves it across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "trader-migration-"));
    const path = join(dir, "previous.sqlite");
    try {
      const old = new DatabaseSync(path);
      old.exec("create table positions (id integer primary key, status text, opened_at integer, remaining_pct real); insert into positions values (7,'open',123,25)");
      old.close();
      for (let i = 0; i < 2; i++) {
        const db = new TraderDatabase(path);
        try {
          expect(db.openPositions()[0]).toMatchObject({ id: 7, remainingPct: 25, exitPending: false, nativeExits: undefined });
        } finally {
          db.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accounts for fractions of the remaining balance at the latest price", () => {
    const db = new TraderDatabase(":memory:");
    db.openPosition(intent, 1, "buy", 100);
    const [first] = db.openPositions();
    db.recordExit({ ...first, currentPriceUsd: 5 }, "first_take_profit", 50);
    const [second] = db.openPositions();
    expect(second).toMatchObject({ remainingPct: 50, realizedPnlUsd: 200, pnlUsd: 200, trailingActive: true });
    db.recordExit({ ...second, currentPriceUsd: 7 }, "second_take_profit", 50);
    const [last] = db.openPositions();
    expect(last).toMatchObject({ remainingPct: 25, realizedPnlUsd: 350, pnlUsd: 150, realizedPnlPct: 350 });
    db.recordExit({ ...last, currentPriceUsd: 3 }, "manual_close", 100);
    expect(db.monitoringSnapshot().closed[0]).toMatchObject({ remainingPct: 0, realizedPnlUsd: 400 });
    expect(db.realizedHistory().reduce((sum, item) => sum + Number(item.usd), 0)).toBe(400);
    db.close();
  });

  it("reserves capacity for pending buys and only expires known failures", () => {
    vi.useFakeTimers();
    const db = new TraderDatabase(":memory:");
    const risk = { ...config.risk, max_daily_trades: 1 };
    expect(db.reserveEntry(intent.token, "1", risk, 10)).toBeNull();
    expect(db.reserveEntry(other, "2", risk, 10)).toMatch(/daily/);
    expect(db.reserveEntry(other, "2", { ...config.risk, max_open_positions: 1 })).toMatch(/open/);
    db.markTokenReservation(intent.token, "failed");
    expect(db.reserveEntry(intent.token, "3", risk, 10)).toBe("duplicate");
    vi.advanceTimersByTime(11000);
    expect(db.reserveEntry(intent.token, "3", risk, 10)).toBeNull();
    db.markTokenReservation(intent.token, "uncertain");
    vi.advanceTimersByTime(11000);
    expect(db.reserveEntry(intent.token, "4", risk, 10)).toBe("duplicate");
    db.markTokenReservation(intent.token, "bought");
    db.recordTrade(intent, "bought");
    expect(db.reserveEntry(other, "5", risk)).toMatch(/daily/);
    expect(db.reserveEntry(intent.token, "6", risk, 10)).toBe("duplicate");
    db.close();
  });

  it("keeps ambiguous exits locked and releases definitive failures", () => {
    const db = new TraderDatabase(":memory:");
    db.openPosition(intent, 1);
    const [p] = db.openPositions();
    expect(db.claimExit(p)).toBe(true);
    expect(db.claimExit(p)).toBe(false);
    db.recordExit(p, "stop_loss", 100, undefined, "rejected");
    expect(db.claimExit(p)).toBe(true);
    db.recordExit(p, "stop_loss", 100, undefined, "timeout", true);
    expect(db.claimExit(p)).toBe(false);
    expect(db.openPositions()[0].remainingPct).toBe(100);
    db.close();
  });

  it("expires disconnected worker heartbeats", () => {
    vi.useFakeTimers();
    const db = new TraderDatabase(":memory:");
    expect(db.workerOnline()).toBe(false);
    db.heartbeat(true);
    expect(db.workerOnline()).toBe(true);
    vi.advanceTimersByTime(31000);
    expect(db.workerOnline()).toBe(false);
    db.close();
  });

  it.each([true, false])("serializes slow checks and respects native ownership %s", async native => {
    vi.useFakeTimers();
    const db = new TraderDatabase(":memory:");
    db.openPosition(intent, 1, "buy", 100, native);
    const tokenSnapshot = vi.fn(() => new Promise(resolve => setTimeout(() => resolve(market), 250)));
    const sell = vi.fn().mockResolvedValue({ confirmed: true });
    const executor = { tokenSnapshot, sell, tokenBalance: vi.fn().mockResolvedValue({ balance: "100" }) } as unknown as GmgnExecutor;
    const timer = startPositionMonitor(config, db, executor, pino({ level: "silent" }), new TelegramNotifier(config));
    await vi.advanceTimersByTimeAsync(275);
    clearInterval(timer);
    expect(tokenSnapshot).toHaveBeenCalledTimes(1);
    expect(sell).toHaveBeenCalledTimes(native ? 0 : 1);
    expect(db.openPositions()[0].remainingPct).toBe(native ? 100 : 50);
    db.close();
  });
});

describe("GMGN boundaries", () => {
  const options = {
    dryRun: true, path: "gmgn-cli", apiKeyEnv: "UNUSED", privateKeyEnv: "UNUSED", executionMode: "cli" as const,
    apiHost: "https://example.invalid", orderPollAttempts: 0, orderPollIntervalMs: 1,
    defaultSlippageBps: 500, attachExitOrders: true, exitStrategy: strategy
  };
  it("uses the same two-stage plan for every generated caller, GMGN and the local ledger", async () => {
    const yaml = execFileSync(process.execPath, ["scripts/build-charlie-config.cjs"], {
      env: { RAILWAY_VARS_JSON: JSON.stringify({ CONFIG_YAML: readFileSync("config.example.yaml", "utf8") }) },
      encoding: "utf8"
    });
    vi.stubEnv("CONFIG_YAML", yaml);
    const db = new TraderDatabase(":memory:");
    try {
      const settings = loadConfig();
      const profiles = settings.approved_accounts.map(a => profileForAccount(settings, a));
      expect(profiles).toHaveLength(4);
      for (const profile of profiles) {
        expect(profile).toMatchObject({ amount: "0.06 SOL", priority_fee: "0.0001 SOL", slippage_bps: 2000,
          exit_strategy: { stop_loss_pct: -60, first_take_profit_multiple: 4, take_profit_sell_pct: 60,
            second_take_profit_multiple: 10, second_take_profit_sell_pct: 50,
            trailing_stop_enabled: false, momentum_take_profit_enabled: false } });
      }
      const p = profiles[0];
      const buy = { ...intent, amount: p.amount, priorityFee: p.priority_fee, slippageBps: p.slippage_bps, exitStrategy: p.exit_strategy };
      const executor = new GmgnExecutor(options);
      const swaps = vi.spyOn(executor as any, "executeSwap");
      const purchase = await executor.buy(buy);
      expect(purchase.stdout).toContain("--amount 60000000");
      expect(swaps.mock.calls[0][1]).toMatchObject({
        input_amount: "60000000", sell_ratio_type: "hold_amount",
        condition_orders: [
          {order_type:"profit_stop",price_scale:"300",sell_ratio:"60"},
          {order_type:"loss_stop",price_scale:"60",sell_ratio:"100"},
          {order_type:"profit_stop",price_scale:"900",sell_ratio:"50"}
        ]
      });
      db.openPosition(buy, 1, "entry", 100);
      const at = (priceUsd: number) => evaluateExit(db.openPositions()[0], { ...market, priceUsd, priceChange5mPct: -80 }, settings);
      expect(at(3.99)).toBeNull();
      for (const [price, sell, left] of [[4,60,40],[10,50,20]]) {
        const position = db.openPositions()[0];
        const decision = at(price)!;
        expect(decision.sellPct).toBe(sell);
        await executor.sell(position, sell, decision.reason);
        db.recordExit({ ...position, currentPriceUsd: price }, decision.reason, sell);
        expect(db.openPositions()[0].remainingPct).toBe(left);
      }
      expect(at(12)).toBeNull();
      expect(at(4)).toBeNull();
      expect(at(0.4)).toMatchObject({ reason: "stop_loss", sellPct: 100 });
      for (const [args, params] of swaps.mock.calls) {
        expect((args as string[]).join(" ")).toContain("--slippage 20");
        expect((args as string[]).join(" ")).toContain("--priority-fee 0.0001 --tip-fee 0.0001");
        expect(params).toMatchObject({ slippage: 20, priority_fee: "0.0001", tip_fee: "0.0001" });
      }
    } finally {
      db.close();
      vi.unstubAllEnvs();
    }
  });

  it("preserves fractional slippage and rejects unknown or hash-only receipts", async () => {
    const executor = new GmgnExecutor(options);
    expect((await executor.buy(intent)).stdout).toContain("--slippage 1.25");
    for (const stdout of ["{}", '{"status":"success"}', '{"tx_hash":"hash"}', '{"status":"pending"}']) {
      vi.spyOn(executor as any, "runCliSwap").mockResolvedValue({ stdout, stderr: "", confirmed: false });
      await expect(executor.buy(intent)).rejects.toBeInstanceOf(UncertainOrderError);
    }
  });
  it("preserves native order ownership through confirmation polling", async () => {
    const executor = new GmgnExecutor({ ...options, dryRun: false });
    vi.spyOn(executor as any, "runCliSwap").mockResolvedValue({
      stdout: JSON.stringify({ order_id: "buy", strategy_order_id: "strategy", status: "pending" }), confirmed: false
    });
    vi.spyOn(executor as any, "run").mockResolvedValue({
      stdout: JSON.stringify({ status: "successful", report: { price_usd: "2", output_token_decimals: 0 } }), confirmed: false
    });
    await expect((executor as any).executeSwap([], { chain: "sol" })).resolves.toMatchObject({
      confirmed: true, orderId: "buy", strategyOrderId: "strategy", fillPriceUsd: 2, outputTokenDecimals: 0
    });
  });

  it("permits market-only dry runs while swaps and wallet reads remain simulated", async () => {
    const executor = new GmgnExecutor({ ...options, dryRunMarketData: true });
    const api = vi.spyOn(executor as any, "apiClient").mockResolvedValue({
      getTokenInfo: async () => ({ price: { price: 10 }, circulating_supply: 10, pool: { liquidity: 25 }, dev: { creator_address: "dev" } }),
      getTokenKline: async () => ({ list: [5,6,7,8,9,10].map(close => ({ close })) })
    });
    expect(await executor.tokenSnapshot("solana", "mint")).toMatchObject({ marketCapUsd: 100, liquidityUsd: 25, developer: "dev", priceChange5mPct: 100 });
    expect((await executor.buy(intent)).status).toBe("dry-run");
    expect(await executor.tokenBalance("solana", "mint")).toBe("");
    expect(api).toHaveBeenCalledExactlyOnceWith(false);
  });
});
