import { spawn } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import type { Chain, ExitStrategy, MarketSnapshot, Position, TradeIntent } from "../domain.js";
import type { ChainWallets } from "../config.js";

export interface GmgnExecutorOptions {
  path: string;
  dryRun: boolean;
  walletAddress?: string;
  walletAddresses?: ChainWallets;
  apiKeyEnv: string;
  privateKeyEnv: string;
  executionMode: "cli" | "api";
  apiHost: string;
  orderPollAttempts: number;
  orderPollIntervalMs: number;
  defaultSlippageBps: number;
  attachExitOrders: boolean;
  exitStrategy: ExitStrategy;
}

export interface ExecutionResult {
  txHash?: string;
  orderId?: string;
  status?: string;
  confirmed: boolean;
  fillPriceUsd?: number;
  inputAmount?: string;
  outputAmount?: string;
  outputToken?: string;
  inputTokenDecimals?: number;
  outputTokenDecimals?: number;
  raw?: unknown;
  confirmationMs?: number;
  stdout: string;
  stderr: string;
}

export class GmgnExecutor {
  constructor(private readonly options: GmgnExecutorOptions) {}

  async buy(intent: TradeIntent): Promise<ExecutionResult> {
    const input = currencyForChain(intent.token.chain);
    const wallet = walletForChain(this.options, intent.token.chain);
    const args = [
      "swap",
      "--chain", toGmgnChain(intent.token.chain),
      "--from", wallet,
      "--input-token", input.address,
      "--output-token", intent.token.contract,
      "--amount", toSmallestUnit(intent.amount, input.decimals),
      "--slippage", String(Math.ceil(intent.slippageBps / 100)),
      "--raw"
    ];

    appendPriorityArgs(args, intent.token.chain, intent.priorityFee);
    appendAntiMev(args, intent.token.chain);
    appendExitConditionOrders(args, this.options, intent.exitStrategy);
    appendConditionOrderFeeArgs(args, intent.token.chain, intent.priorityFee, this.options);
    appendAutomationConfirmation(args, this.options);

    return this.executeSwap(args, swapParamsForBuy(intent, wallet, input.address, toSmallestUnit(intent.amount, input.decimals), this.options));
  }

  async sell(position: Position, sellPct: number, reason: string): Promise<ExecutionResult> {
    const output = currencyForChain(position.chain);
    const wallet = walletForChain(this.options, position.chain);
    const args = [
      "swap",
      "--chain", toGmgnChain(position.chain),
      "--from", wallet,
      "--input-token", position.contract,
      "--output-token", output.address,
      "--percent", String(sellPct),
      "--slippage", slippagePct(this.options.defaultSlippageBps),
      "--raw"
    ];

    appendAntiMev(args, position.chain);
    appendAutomationConfirmation(args, this.options);

    void reason;
    return this.executeSwap(args, swapParamsForSell(position, wallet, output.address, sellPct, this.options));
  }

  async tokenSnapshot(chain: string, contract: string): Promise<MarketSnapshot | null> {
    const info = await this.run(["token", "info", "--chain", toGmgnChain(chain), "--address", contract, "--raw"], false);
    const kline = await this.run([
      "market", "kline",
      "--chain", toGmgnChain(chain),
      "--address", contract,
      "--resolution", "1m",
      "--raw"
    ], false);
    const payload = parseJson(info.stdout);
    const data = objectFrom(payload?.data ?? payload);
    const klinePayload = parseJson(kline.stdout);
    const candles = extractCandles(klinePayload);
    const priceUsd = numberFrom(getNested(data, ["price", "price"]) ?? data?.price_usd ?? data?.price ?? data?.usd_price);

    if (!priceUsd) {
      return null;
    }

    return {
      chain: chain as MarketSnapshot["chain"],
      contract,
      priceUsd,
      liquidityUsd: numberFrom(data.liquidity ?? data.liquidity_usd),
      marketCapUsd: numberFrom(data.market_cap ?? data.market_cap_usd),
      volume5mUsd: sumLast(candles, 5, "volume"),
      volume1hUsd: sumLast(candles, 60, "volume"),
      priceChange5mPct: changePct(candles, 5),
      priceChange1hPct: changePct(candles, 60),
      sampledAt: Date.now()
    };
  }

  async tokenBalance(chain: string, contract: string): Promise<unknown> {
    const wallet = walletForChain(this.options, chain);
    if (this.options.executionMode === "api" && !this.options.dryRun) {
      const client = await this.apiClient(false);
      return client.getWalletTokenBalance(toGmgnChain(chain), wallet, contract);
    }

    const result = await this.run(["portfolio", "token-balance", "--chain", toGmgnChain(chain), "--wallet", wallet, "--token", contract, "--raw"], false);
    return parseJson(result.stdout) ?? result.stdout;
  }

  private async executeSwap(args: string[], apiParams: Record<string, unknown>): Promise<ExecutionResult> {
    const submittedAt = Date.now();
    const result = this.options.executionMode === "api" && !this.options.dryRun
      ? await this.runApiSwap(apiParams)
      : await this.runCliSwap(args);

    const normalized = normalizeExecution(result);
    if (isFailedStatus(normalized.status)) {
      throw new Error(`GMGN order failed: ${normalized.status}`);
    }

    if (normalized.orderId && !normalized.confirmed && !this.options.dryRun) {
      const confirmation = await this.pollOrder(normalized.orderId, String(apiParams.chain));
      const confirmed = normalizeExecution(confirmation);
      if (!confirmed.confirmed) {
        throw new Error(`GMGN order was not confirmed after polling: ${confirmed.status ?? "unknown"}`);
      }

      return {
        ...confirmed,
        confirmationMs: Date.now() - submittedAt
      };
    }

    return {
      ...normalized,
      confirmationMs: Date.now() - submittedAt
    };
  }

  private async runCliSwap(args: string[]): Promise<ExecutionResult> {
    const result = await this.run(args);
    return result;
  }

  private async runApiSwap(params: Record<string, unknown>): Promise<ExecutionResult> {
    const client = await this.apiClient(true);
    const raw = await client.swap(params);
    return {
      stdout: JSON.stringify(raw),
      stderr: "",
      raw,
      confirmed: false
    };
  }

  private async pollOrder(orderId: string, chain: string): Promise<ExecutionResult> {
    let last: ExecutionResult | null = null;
    for (let attempt = 0; attempt <= this.options.orderPollAttempts; attempt += 1) {
      if (attempt > 0) {
        await sleep(this.options.orderPollIntervalMs);
      }

      if (this.options.executionMode === "api") {
        const client = await this.apiClient(true);
        const raw = await client.queryOrder(orderId, chain);
        last = { stdout: JSON.stringify(raw), stderr: "", raw, confirmed: false };
      } else {
        last = await this.run(["order", "get", "--chain", chain, "--order-id", orderId, "--raw"], false);
      }

      const normalized = normalizeExecution(last);
      if (normalized.confirmed || isFailedStatus(normalized.status)) {
        return normalized;
      }
    }

    return last ? normalizeExecution(last) : { stdout: "", stderr: "", confirmed: false, status: "unknown" };
  }

  private async run(args: string[], allowDryRun = true): Promise<ExecutionResult> {
    if (this.options.dryRun && allowDryRun) {
      return { stdout: `[dry-run] ${this.options.path} ${args.join(" ")}`, stderr: "", confirmed: true, status: "dry-run" };
    }

    if (this.options.dryRun) {
      return { stdout: "", stderr: "", confirmed: true, status: "dry-run" };
    }

    const env = executionEnv(this.options);
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.path, args, { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`GMGN exited with code ${code}: ${stderr || stdout}`));
          return;
        }

        resolve({ stdout, stderr, confirmed: false });
      });
    });
  }

  private async apiClient(requirePrivateKey: boolean): Promise<any> {
    validateLiveCredentials(this.options, requirePrivateKey);
    const { OpenApiClient } = await import("gmgn-cli/dist/client/OpenApiClient.js");
    return new OpenApiClient({
      apiKey: process.env[this.options.apiKeyEnv] as string,
      privateKeyPem: process.env[this.options.privateKeyEnv] ? normalizeGmgnPrivateKey(process.env[this.options.privateKeyEnv] as string) : undefined,
      host: this.options.apiHost
    });
  }
}

function extractTxHash(output: string): string | undefined {
  return output.match(/\b[1-9A-HJ-NP-Za-km-z]{64,88}\b/)?.[0] ?? output.match(/\b0x[a-fA-F0-9]{64}\b/)?.[0];
}

function extractFillPrice(output: string): number | undefined {
  const payload = objectFrom(parseJson(output));
  return numberFrom(
    payload?.fill_price_usd ??
    payload?.price_usd ??
    getNested(payload, ["report", "price_usd"]) ??
    getNested(payload, ["data", "report", "price_usd"]) ??
    getNested(payload, ["data", "price_usd"])
  );
}

function normalizeExecution(result: ExecutionResult): ExecutionResult {
  const payload = objectFrom(result.raw ?? parseJson(result.stdout));
  const data = objectFrom(payload.data ?? payload);
  const report = objectFrom(data.report ?? payload.report);
  const status = stringFrom(data.status ?? data.state ?? payload.status) ?? result.status;
  const txHash = stringFrom(data.hash ?? data.tx_hash ?? data.txHash ?? payload.hash ?? payload.tx_hash) ?? extractTxHash(result.stdout);
  const orderId = stringFrom(data.order_id ?? data.orderId ?? payload.order_id);

  return {
    ...result,
    raw: result.raw ?? payload,
    txHash,
    orderId,
    status,
    confirmed: result.confirmed || isConfirmedStatus(status) || Boolean(txHash && !orderId && !status),
    fillPriceUsd: numberFrom(report.price_usd ?? data.price_usd) ?? result.fillPriceUsd ?? extractFillPrice(result.stdout),
    inputAmount: stringFrom(report.input_amount),
    outputAmount: stringFrom(report.output_amount),
    outputToken: stringFrom(report.output_token),
    inputTokenDecimals: numberFrom(report.input_token_decimals),
    outputTokenDecimals: numberFrom(report.output_token_decimals)
  };
}

function parseJson(output: string): Record<string, unknown> | null {
  try {
    return JSON.parse(output) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function objectFrom(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function numberFrom(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function toGmgnChain(chain: string): string {
  if (chain === "solana") return "sol";
  if (chain === "ethereum") return "eth";
  return chain;
}

function walletForRun(options: GmgnExecutorOptions): string {
  const wallet = options.walletAddress || process.env.GMGN_WALLET_ADDRESS;
  if (wallet) return wallet;
  if (options.dryRun) return "dry-run-wallet";
  throw new Error("GMGN_WALLET_ADDRESS is required for live GMGN swaps.");
}

function walletForChain(options: GmgnExecutorOptions, chain: string): string {
  const normalized = normalizeChain(chain);
  const wallet =
    options.walletAddresses?.[normalized] ||
    process.env[walletEnvName(normalized)] ||
    options.walletAddress ||
    process.env.GMGN_WALLET_ADDRESS;

  if (wallet) return wallet;
  if (options.dryRun) return `dry-run-${normalized}-wallet`;
  throw new Error(`${walletEnvName(normalized)} or GMGN_WALLET_ADDRESS is required for live ${normalized} GMGN swaps.`);
}

function normalizeChain(chain: string): Chain {
  if (chain === "sol") return "solana";
  if (chain === "eth") return "ethereum";
  if (chain === "solana" || chain === "ethereum" || chain === "base" || chain === "bsc") return chain;
  throw new Error(`Unsupported chain: ${chain}`);
}

function walletEnvName(chain: Chain): string {
  if (chain === "solana") return "GMGN_SOLANA_WALLET_ADDRESS";
  if (chain === "ethereum") return "GMGN_ETHEREUM_WALLET_ADDRESS";
  if (chain === "base") return "GMGN_BASE_WALLET_ADDRESS";
  return "GMGN_BSC_WALLET_ADDRESS";
}

function appendAutomationConfirmation(args: string[], options: GmgnExecutorOptions): void {
  if (!options.dryRun) {
    validateLiveCredentials(options);
    if (!truthy(process.env.GMGN_ALLOW_AUTOMATED_TRADES)) {
      throw new Error("Set GMGN_ALLOW_AUTOMATED_TRADES=1 or true for headless production execution.");
    }
  }
}

function validateLiveCredentials(options: GmgnExecutorOptions, requirePrivateKey = true): void {
  const names = requirePrivateKey ? [options.apiKeyEnv, options.privateKeyEnv] : [options.apiKeyEnv];
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing GMGN live execution credential(s): ${missing.join(", ")}.`);
  }

  if (requirePrivateKey) {
    assertGmgnSigningKey(process.env[options.privateKeyEnv] ?? "", options.privateKeyEnv);
  }
}

export function assertGmgnSigningKey(value: string, envName = "GMGN_PRIVATE_KEY"): void {
  const normalized = normalizeGmgnPrivateKey(value);
  if (!normalized) {
    throw new Error(
      `${envName} is required for GMGN signed execution. Run gmgn-cli config to generate/apply the GMGN API key and signing private key.`
    );
  }

  if (normalized.includes("-----BEGIN")) {
    try {
      createPrivateKey(normalized);
    } catch {
      throw new Error(
        `${envName} is not a valid GMGN PEM signing key. If you copied it into Railway, remove wrapping quotes and keep escaped newlines as \\n.`
      );
    }
  }
}

export function normalizeGmgnPrivateKey(value: string): string {
  let normalized = value.trim();
  if (
    (normalized.startsWith('"') && normalized.endsWith('"')) ||
    (normalized.startsWith("'") && normalized.endsWith("'"))
  ) {
    normalized = normalized.slice(1, -1).trim();
  }

  return normalized.replace(/\\n/g, "\n").trim();
}

function truthy(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function executionEnv(options: GmgnExecutorOptions): NodeJS.ProcessEnv {
  const privateKey = process.env[options.privateKeyEnv];
  return {
    ...process.env,
    GMGN_API_KEY: process.env[options.apiKeyEnv],
    GMGN_PRIVATE_KEY: privateKey ? normalizeGmgnPrivateKey(privateKey) : undefined,
    GMGN_WALLET_ADDRESS: walletForRun(options)
  };
}

function appendAntiMev(args: string[], chain: string): void {
  if (chain !== "base") {
    args.push("--anti-mev");
  }
}

function appendPriorityArgs(args: string[], chain: string, priorityFee: string): void {
  if (chain === "solana") {
    args.push("--priority-fee", priorityFee.replace(/\s*SOL$/i, ""));
  }
}

function appendConditionOrderFeeArgs(args: string[], chain: string, priorityFee: string, options: GmgnExecutorOptions): void {
  if (chain === "solana" && options.attachExitOrders) {
    args.push("--tip-fee", priorityFee.replace(/\s*SOL$/i, ""));
  }
}

function swapParamsForBuy(intent: TradeIntent, fromAddress: string, inputToken: string, amount: string, options: GmgnExecutorOptions): Record<string, unknown> {
  const conditionOrders = buildExitConditionOrders(options, intent.exitStrategy);
  return {
    chain: toGmgnChain(intent.token.chain),
    from_address: fromAddress,
    input_token: inputToken,
    output_token: intent.token.contract,
    input_amount: amount,
    slippage: Number(slippagePct(intent.slippageBps)),
    is_anti_mev: intent.token.chain !== "base",
    ...(conditionOrders ? { condition_orders: conditionOrders, sell_ratio_type: "hold_amount" } : {}),
    ...(intent.token.chain === "solana" ? {
      priority_fee: intent.priorityFee.replace(/\s*SOL$/i, ""),
      ...(conditionOrders ? { tip_fee: intent.priorityFee.replace(/\s*SOL$/i, "") } : {})
    } : {})
  };
}

function appendExitConditionOrders(args: string[], options: GmgnExecutorOptions, strategy: ExitStrategy): void {
  const conditionOrders = buildExitConditionOrders(options, strategy);
  if (!conditionOrders) return;

  args.push("--condition-orders", JSON.stringify(conditionOrders), "--sell-ratio-type", "hold_amount");
}

function buildExitConditionOrders(options: GmgnExecutorOptions, strategy: ExitStrategy): ConditionOrder[] | null {
  if (!options.attachExitOrders) return null;

  const firstProfitScale = profitScaleFromMultiple(strategy.first_take_profit_multiple);
  const sellRatio = percentString(strategy.take_profit_sell_pct);
  const stopLossScale = percentString(Math.abs(strategy.stop_loss_pct));
  const trailingDrawdown = percentString(Math.abs(strategy.trailing_drawdown_pct));

  const orders: ConditionOrder[] = [
    { order_type: "profit_stop", side: "sell", price_scale: firstProfitScale, sell_ratio: sellRatio },
    { order_type: "loss_stop", side: "sell", price_scale: stopLossScale, sell_ratio: "100" }
  ];

  if (strategy.second_take_profit_multiple) {
    orders.push({ order_type: "profit_stop", side: "sell", price_scale: profitScaleFromMultiple(strategy.second_take_profit_multiple), sell_ratio: sellRatio });
  }

  if (strategy.trailing_stop_enabled) {
    orders.push({ order_type: "profit_stop_trace", side: "sell", price_scale: firstProfitScale, drawdown_rate: trailingDrawdown, sell_ratio: "100" });
  }

  return orders;
}

interface ConditionOrder {
  order_type: string;
  side: "sell";
  price_scale: string;
  sell_ratio: string;
  drawdown_rate?: string;
}

function profitScaleFromMultiple(multiple: number): string {
  return percentString((multiple - 1) * 100);
}

function percentString(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function swapParamsForSell(position: Position, fromAddress: string, outputToken: string, sellPct: number, options: GmgnExecutorOptions): Record<string, unknown> {
  return {
    chain: toGmgnChain(position.chain),
    from_address: fromAddress,
    input_token: position.contract,
    output_token: outputToken,
    input_amount: "0",
    input_amount_bps: String(Math.round(sellPct * 100)),
    slippage: Number(slippagePct(options.defaultSlippageBps)),
    is_anti_mev: position.chain !== "base"
  };
}

function slippagePct(slippageBps: number): string {
  return String(Math.ceil(slippageBps / 100));
}

function currencyForChain(chain: string): { address: string; decimals: number } {
  if (chain === "solana") return { address: "So11111111111111111111111111111111111111112", decimals: 9 };
  if (chain === "bsc") return { address: "0x0000000000000000000000000000000000000000", decimals: 18 };
  if (chain === "base") return { address: "0x0000000000000000000000000000000000000000", decimals: 18 };
  if (chain === "ethereum") return { address: "0x0000000000000000000000000000000000000000", decimals: 18 };
  throw new Error(`Unsupported chain: ${chain}`);
}

function toSmallestUnit(amount: string, decimals: number): string {
  const match = amount.trim().match(/^(\d+(?:\.\d+)?)/);
  if (!match) throw new Error(`Invalid amount: ${amount}`);
  const [whole, fraction = ""] = match[1].split(".");
  const padded = `${fraction}${"0".repeat(decimals)}`.slice(0, decimals);
  return `${whole}${padded}`.replace(/^0+(?=\d)/, "");
}

function getNested(object: unknown, path: string[]): unknown {
  return path.reduce<unknown>((current, key) => {
    if (current && typeof current === "object" && key in current) {
      return (current as Record<string, unknown>)[key];
    }
    return undefined;
  }, object);
}

interface CandleLike {
  close?: number;
  volume?: number;
}

function extractCandles(payload: Record<string, unknown> | null): CandleLike[] {
  const rows = (payload?.data ?? payload) as unknown;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    if (Array.isArray(row)) {
      return { close: numberFrom(row[4]), volume: numberFrom(row[5]) };
    }
    if (row && typeof row === "object") {
      const item = row as Record<string, unknown>;
      return { close: numberFrom(item.close ?? item.c), volume: numberFrom(item.volume ?? item.v) };
    }
    return {};
  });
}

function sumLast(candles: CandleLike[], count: number, key: keyof CandleLike): number | undefined {
  const values = candles.slice(-count).map((candle) => candle[key]).filter((value): value is number => typeof value === "number");
  if (values.length === 0) return undefined;
  return values.reduce((sum, value) => sum + value, 0);
}

function changePct(candles: CandleLike[], lookback: number): number | undefined {
  const recent = candles.at(-1)?.close;
  const previous = candles.at(-lookback)?.close;
  if (!recent || !previous) return undefined;
  return ((recent - previous) / previous) * 100;
}

function isConfirmedStatus(status: string | undefined): boolean {
  return ["confirmed", "successful", "success"].includes(String(status ?? "").toLowerCase());
}

function isFailedStatus(status: string | undefined): boolean {
  return ["failed", "expired", "error"].includes(String(status ?? "").toLowerCase());
}

function stringFrom(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  if (typeof value === "number") return String(value);
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
