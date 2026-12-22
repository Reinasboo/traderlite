import { readFileSync } from "node:fs";
import "dotenv/config";
import YAML from "yaml";
import { z } from "zod";
import type { Chain, ExitStrategy } from "./domain.js";

const ExitStrategySchema = z.object({
  stop_loss_pct: z.number().max(0).default(-60),
  first_take_profit_multiple: z.number().positive().default(4),
  second_take_profit_multiple: z.number().positive().nullable().optional().default(10),
  take_profit_sell_pct: z.number().positive().max(100).default(60),
  second_take_profit_sell_pct: z.number().positive().max(100).default(50),
  trailing_stop_enabled: z.boolean().default(false),
  trailing_drawdown_pct: z.number().negative().default(-50),
  momentum_take_profit_enabled: z.boolean().default(false),
  momentum_min_multiple: z.number().positive().default(5),
  momentum_negative_change_5m_pct: z.number().negative().default(-15)
});

const ProfileSchema = z.object({
  amount: z.string().min(1),
  slippage_bps: z.number().int().min(0).max(10_000),
  priority_fee: z.string().min(1),
  delay_ms: z.union([z.number().int().min(0), z.literal("random")]).default(0),
  exit_strategy: ExitStrategySchema.partial().optional()
});

const ConfigSchema = z.object({
  dashboard: z.object({
    auth_enabled: z.boolean().default(false),
    username: z.string().default("admin"),
    password: z.string().optional()
  }).default({ auth_enabled: false, username: "admin" }),
  telegram: z.object({
    api_id: z.number().int().positive(),
    api_hash: z.string().min(1),
    session: z.string().default(""),
    groups: z.array(z.object({
      id: z.union([z.string(), z.number()]),
      title: z.string().optional(),
      enabled: z.boolean().default(true)
    })).default([])
  }),
  notifications: z.object({
    telegram: z.object({
      enabled: z.boolean().default(false),
      chat_id: z.union([z.string(), z.number()]).optional()
    }).default({ enabled: false })
  }).default({ telegram: { enabled: false } }),
  database: z.object({
    path: z.string().min(1).default("./trader-lite.sqlite")
  }).default({ path: "./trader-lite.sqlite" }),
  gmgn: z.object({
    path: z.string().min(1).default("gmgn-cli"),
    dry_run_market_data: z.boolean().default(false),
    dry_run: z.boolean().default(true),
    wallet_address: z.string().optional(),
    wallet_addresses: z.object({
      solana: z.string().optional(),
      ethereum: z.string().optional(),
      base: z.string().optional(),
      bsc: z.string().optional()
    }).default({}),
    api_key_env: z.string().default("GMGN_API_KEY"),
    private_key_env: z.string().default("GMGN_PRIVATE_KEY"),
    execution_mode: z.enum(["cli", "api"]).default("cli"),
    api_host: z.string().url().default("https://openapi.gmgn.ai"),
    order_poll_attempts: z.number().int().min(0).default(3),
    order_poll_interval_ms: z.number().int().positive().default(5000),
    attach_exit_orders: z.boolean().default(true)
  }),
  jupiter: z.object({
    enabled: z.boolean().default(false),
    api_host: z.string().url().default("https://api.jup.ag"),
    api_key_env: z.string().default("JUPITER_API_KEY"),
    rpc_url_env: z.string().default("HELIUS_RPC_URL"),
    private_key_env: z.string().default("JUPITER_PRIVATE_KEY")
  }).default({ enabled: false, api_host: "https://api.jup.ag", api_key_env: "JUPITER_API_KEY", rpc_url_env: "HELIUS_RPC_URL", private_key_env: "JUPITER_PRIVATE_KEY" }),
  trade: z.object({
    default_amount: z.string().min(1),
    default_slippage_bps: z.number().int().min(0).max(10_000),
    default_priority_fee: z.string().min(1),
    default_delay_ms: z.union([z.number().int().min(0), z.literal("random")]).default(0),
    duplicate_window_seconds: z.number().int().positive().default(86_400),
    exit_monitor_interval_ms: z.number().int().positive().default(5000),
    exit_strategy: ExitStrategySchema.default({
      stop_loss_pct: -60,
      first_take_profit_multiple: 4,
      second_take_profit_multiple: 10,
      take_profit_sell_pct: 60,
      second_take_profit_sell_pct: 50,
      trailing_stop_enabled: false,
      trailing_drawdown_pct: -50,
      momentum_take_profit_enabled: false,
      momentum_min_multiple: 5,
      momentum_negative_change_5m_pct: -15
    })
  }),
  risk: z.object({
    max_market_cap: z.number().positive().optional(),
    min_liquidity: z.number().positive().optional(),
    max_position_size: z.string().optional(),
    blacklist_tokens: z.array(z.string()).default([]),
    blacklist_developers: z.array(z.string()).default([]),
    max_daily_trades: z.number().int().positive().optional(),
    max_open_positions: z.number().int().positive().optional()
  }).default({ blacklist_tokens: [], blacklist_developers: [] }),
  approved_accounts: z.array(z.object({
    username: z.string().optional(),
    telegram_id: z.union([z.string(), z.number()]).optional(),
    display_name: z.string().optional(),
    groups: z.array(z.union([z.string(), z.number()])).default([]),
    enabled: z.boolean().default(true),
    profile: ProfileSchema.partial().default({})
  })).default([])
});

export type AppConfig = z.infer<typeof ConfigSchema>;
export type AccountProfile = Omit<z.infer<typeof ProfileSchema>, "exit_strategy"> & { exit_strategy: ExitStrategy };
export type ChainWallets = Partial<Record<Chain, string>>;

export function loadConfig(path = process.env.CONFIG_PATH ?? "config.example.yaml"): AppConfig {
  const raw = process.env.CONFIG_YAML?.trim() ? process.env.CONFIG_YAML : readFileSync(path, "utf8");
  const config = ConfigSchema.parse(applyEnvOverrides(YAML.parse(raw)));
  if (config.gmgn.dry_run && config.database.path !== ":memory:") {
    config.database.path += config.gmgn.dry_run_market_data ? ".paper.sqlite" : ".dry-run.sqlite";
  }
  return config;
}

export function profileForAccount(config: AppConfig, account: AppConfig["approved_accounts"][number]): AccountProfile {
  return {
    amount: account.profile.amount ?? config.trade.default_amount,
    slippage_bps: account.profile.slippage_bps ?? config.trade.default_slippage_bps,
    priority_fee: account.profile.priority_fee ?? config.trade.default_priority_fee,
    delay_ms: account.profile.delay_ms ?? config.trade.default_delay_ms,
    exit_strategy: {
      ...config.trade.exit_strategy,
      ...account.profile.exit_strategy
    }
  };
}

function applyEnvOverrides(rawConfig: unknown): unknown {
  const config = rawConfig && typeof rawConfig === "object" ? rawConfig as Record<string, unknown> : {};
  const telegram = objectAt(config, "telegram");
  const dashboard = objectAt(config, "dashboard");
  const database = objectAt(config, "database");
  const gmgn = objectAt(config, "gmgn");
  const jupiter = objectAt(config, "jupiter");
  const walletAddresses = objectAt(gmgn, "wallet_addresses");
  const notifications = objectAt(config, "notifications");
  const telegramNotifications = objectAt(notifications, "telegram");

  setNumber(telegram, "api_id", process.env.TELEGRAM_API_ID);
  setString(telegram, "api_hash", process.env.TELEGRAM_API_HASH);
  setString(telegram, "session", process.env.TELEGRAM_SESSION);
  setBoolean(dashboard, "auth_enabled", process.env.DASHBOARD_AUTH_ENABLED);
  setString(dashboard, "username", process.env.DASHBOARD_USERNAME);
  setString(dashboard, "password", process.env.DASHBOARD_PASSWORD);
  setString(database, "path", process.env.DATABASE_PATH);
  setString(gmgn, "path", process.env.GMGN_CLI_PATH);
  setBoolean(gmgn, "dry_run_market_data", process.env.GMGN_DRY_RUN_MARKET_DATA);
  setBoolean(gmgn, "dry_run", process.env.GMGN_DRY_RUN);
  setString(gmgn, "wallet_address", process.env.GMGN_WALLET_ADDRESS);
  setString(walletAddresses, "solana", process.env.GMGN_SOLANA_WALLET_ADDRESS);
  setString(walletAddresses, "ethereum", process.env.GMGN_ETHEREUM_WALLET_ADDRESS);
  setString(walletAddresses, "base", process.env.GMGN_BASE_WALLET_ADDRESS);
  setString(walletAddresses, "bsc", process.env.GMGN_BSC_WALLET_ADDRESS);
  setString(gmgn, "execution_mode", process.env.GMGN_EXECUTION_MODE);
  setString(gmgn, "api_host", process.env.GMGN_API_HOST);
  setNumber(gmgn, "order_poll_attempts", process.env.GMGN_ORDER_POLL_ATTEMPTS);
  setNumber(gmgn, "order_poll_interval_ms", process.env.GMGN_ORDER_POLL_INTERVAL_MS);
  setBoolean(gmgn, "attach_exit_orders", process.env.GMGN_ATTACH_EXIT_ORDERS);
  setBoolean(jupiter, "enabled", process.env.JUPITER_ENABLED);
  setString(jupiter, "api_host", process.env.JUPITER_API_HOST);
  setString(jupiter, "api_key_env", process.env.JUPITER_API_KEY_ENV);
  setString(jupiter, "rpc_url_env", process.env.JUPITER_RPC_URL_ENV);
  setString(jupiter, "private_key_env", process.env.JUPITER_PRIVATE_KEY_ENV);
  setBoolean(telegramNotifications, "enabled", process.env.NOTIFY_TELEGRAM_ENABLED);
  setString(telegramNotifications, "chat_id", process.env.NOTIFY_TELEGRAM_CHAT_ID);

  return config;
}

function objectAt(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const current = parent[key];
  if (current && typeof current === "object" && !Array.isArray(current)) {
    return current as Record<string, unknown>;
  }

  const next: Record<string, unknown> = {};
  parent[key] = next;
  return next;
}

function setString(target: Record<string, unknown>, key: string, value: string | undefined): void {
  if (value !== undefined && value.trim() !== "") {
    target[key] = value;
  }
}

function setNumber(target: Record<string, unknown>, key: string, value: string | undefined): void {
  if (value !== undefined && value.trim() !== "") {
    target[key] = Number(value);
  }
}

function setBoolean(target: Record<string, unknown>, key: string, value: string | undefined): void {
  if (value !== undefined && value.trim() !== "") {
    const normalized = value.trim().toLowerCase();
    if (!["1", "true", "yes", "on", "0", "false", "no", "off"].includes(normalized)) {
      throw new Error("Invalid boolean setting for " + key);
    }
    target[key] = ["1", "true", "yes", "on"].includes(normalized);
  }
}
