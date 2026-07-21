import { spawn } from "node:child_process";
import type { MarketSnapshot, Position, TradeIntent } from "../domain.js";

export interface GmgnExecutorOptions {
  path: string;
  dryRun: boolean;
  walletAddress?: string;
  apiKeyEnv: string;
  privateKeyEnv: string;
}

export interface ExecutionResult {
  txHash?: string;
  fillPriceUsd?: number;
  stdout: string;
  stderr: string;
}

export class GmgnExecutor {
  constructor(private readonly options: GmgnExecutorOptions) {}

  async buy(intent: TradeIntent): Promise<ExecutionResult> {
    const input = currencyForChain(intent.token.chain);
    const args = [
      "swap",
      "--chain", toGmgnChain(intent.token.chain),
      "--from", walletForRun(this.options),
      "--input-token", input.address,
      "--output-token", intent.token.contract,
      "--amount", toSmallestUnit(intent.amount, input.decimals),
      "--slippage", String(Math.ceil(intent.slippageBps / 100)),
      "--raw"
    ];

    appendPriorityArgs(args, intent.token.chain, intent.priorityFee);
    appendAntiMev(args, intent.token.chain);
    appendAutomationConfirmation(args, this.options);

    return this.run(args);
  }

  async sell(position: Position, sellPct: number, reason: string): Promise<ExecutionResult> {
    const output = currencyForChain(position.chain);
    const args = [
      "swap",
      "--chain", toGmgnChain(position.chain),
      "--from", walletForRun(this.options),
      "--input-token", position.contract,
      "--output-token", output.address,
      "--percent", String(sellPct),
      "--raw"
    ];

    appendAntiMev(args, position.chain);
    appendAutomationConfirmation(args, this.options);

    void reason;
    return this.run(args);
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

  private async run(args: string[], allowDryRun = true): Promise<ExecutionResult> {
    if (this.options.dryRun && allowDryRun) {
      return { stdout: `[dry-run] ${this.options.path} ${args.join(" ")}`, stderr: "" };
    }

    if (this.options.dryRun) {
      return { stdout: "", stderr: "" };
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

        resolve({ stdout, stderr, txHash: extractTxHash(stdout), fillPriceUsd: extractFillPrice(stdout) });
      });
    });
  }
}

function extractTxHash(output: string): string | undefined {
  return output.match(/\b[1-9A-HJ-NP-Za-km-z]{64,88}\b/)?.[0] ?? output.match(/\b0x[a-fA-F0-9]{64}\b/)?.[0];
}

function extractFillPrice(output: string): number | undefined {
  const payload = parseJson(output);
  return numberFrom(
    payload?.fill_price_usd ??
    payload?.price_usd ??
    getNested(payload, ["report", "price_usd"]) ??
    getNested(payload, ["data", "report", "price_usd"]) ??
    getNested(payload, ["data", "price_usd"])
  );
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

function appendAutomationConfirmation(args: string[], options: GmgnExecutorOptions): void {
  if (!options.dryRun) {
    validateLiveCredentials(options);
    if (process.env.GMGN_ALLOW_AUTOMATED_TRADES !== "1") {
      throw new Error("Set GMGN_ALLOW_AUTOMATED_TRADES=1 for headless production execution.");
    }
    args.push("--yes");
  }
}

function validateLiveCredentials(options: GmgnExecutorOptions): void {
  const missing = [options.apiKeyEnv, options.privateKeyEnv].filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing GMGN live execution credential(s): ${missing.join(", ")}.`);
  }
}

function executionEnv(options: GmgnExecutorOptions): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GMGN_API_KEY: process.env[options.apiKeyEnv],
    GMGN_PRIVATE_KEY: process.env[options.privateKeyEnv],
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
