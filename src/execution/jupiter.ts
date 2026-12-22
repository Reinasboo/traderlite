import bs58 from "bs58";
import { Connection, Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { Position, TradeIntent } from "../domain.js";

export class UncertainOrderError extends Error {}

export interface JupiterExecutorOptions {
  enabled: boolean;
  apiHost: string;
  apiKeyEnv: string;
  rpcUrlEnv: string;
  privateKeyEnv: string;
  dryRun: boolean;
  defaultPriorityFee?: string;
}

export interface JupiterExecutionResult {
  confirmationMs?: number;
  txHash?: string;
  status: string;
  confirmed: boolean;
  inputAmount?: string;
  outputAmount?: string;
  outputToken?: string;
  inputTokenDecimals?: number;
  outputTokenDecimals?: number;
  stdout: string;
  stderr: string;
  raw?: unknown;
}

const SOL = "So11111111111111111111111111111111111111112";

export class JupiterExecutor {
  constructor(private readonly options: JupiterExecutorOptions) {}

  async buy(intent: TradeIntent, wallet: string): Promise<JupiterExecutionResult> {
    if (intent.token.chain !== "solana") throw new Error("Jupiter execution only supports Solana swaps");
    const amount = solAmountToLamports(intent.amount);
    return this.swap({ inputMint: SOL, outputMint: intent.token.contract, amount, slippageBps: intent.slippageBps, wallet, priorityFee: intent.priorityFee });
  }

  async sell(position: Position, sellPct: number, wallet: string): Promise<JupiterExecutionResult> {
    if (position.chain !== "solana") throw new Error("Jupiter execution only supports Solana swaps");
    if (!(sellPct > 0 && sellPct <= 100)) throw new Error("Invalid sell percentage");
    const { amount, decimals, total } = await this.tokenAmount(wallet, position.contract, sellPct);
    if (!this.options.dryRun && position.tokenQuantity) {
      const expected = position.tokenQuantity * position.remainingPct / 100 * 10 ** decimals;
      if (Math.abs(Number(total) - expected) > Math.max(1, expected * 1e-8)) throw new Error("On-chain position mismatch");
    }
    return this.swap({ inputMint: position.contract, outputMint: SOL, amount, slippageBps: position.slippageBps ?? 0, wallet, priorityFee: position.priorityFee, inputTokenDecimals: decimals });
  }

  async walletBalance(wallet: string, mint: string) {
    const { total, decimals } = await this.tokenAmount(wallet, mint, 100);
    return Number(total) / 10 ** decimals;
  }

  private async tokenAmount(wallet: string, mint: string, sellPct: number) {
    if (this.options.dryRun) return { amount: String(Math.max(1, Math.round(sellPct))), decimals: 6, total: 0n };
    const connection = this.connection();
    const accounts = await connection.getParsedTokenAccountsByOwner(new PublicKey(wallet), { mint: new PublicKey(mint) }).catch(() => { throw new Error("Helius balance unavailable"); });
    let total = 0n;
    let decimals = 0;
    for (const account of accounts.value) {
      const info = account.account.data.parsed?.info;
      const tokenAmount = info?.tokenAmount;
      if (tokenAmount?.amount) total += BigInt(tokenAmount.amount);
      if (Number.isInteger(tokenAmount?.decimals)) decimals = tokenAmount.decimals;
    }
    return { amount: ((total * BigInt(Math.round(sellPct * 100))) / 10000n).toString(), decimals, total };
  }

  private async swap(params: { inputMint: string; outputMint: string; amount: string; slippageBps: number; wallet: string; priorityFee?: string; inputTokenDecimals?: number }): Promise<JupiterExecutionResult> {
    if (!this.options.enabled) throw new Error("Jupiter execution is disabled; set JUPITER_ENABLED=true after configuring credentials");
    if (this.options.dryRun) {
      return { status: "dry-run-jupiter", confirmed: true, stdout: `[dry-run] Jupiter ${params.inputMint}->${params.outputMint} amount=${params.amount} slippageBps=${params.slippageBps}`, stderr: "", inputAmount: params.amount, inputTokenDecimals: params.inputTokenDecimals };
    }
    const started = Date.now();
    if (!/^(1|true|yes|on)$/i.test(process.env.GMGN_ALLOW_AUTOMATED_TRADES ?? "")) throw new Error("Automation disabled");
    const apiKey = requiredEnv(this.options.apiKeyEnv);
    const connection = this.connection();
    const keypair = readKeypair(requiredEnv(this.options.privateKeyEnv), this.options.privateKeyEnv);
    if (keypair.publicKey.toBase58() !== params.wallet) throw new Error("JUPITER_PRIVATE_KEY does not match the configured Solana wallet address");
    const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
    if (apiKey) headers["x-api-key"] = apiKey;
    const host = this.options.apiHost.replace(/\/$/, "");
    if (host !== "https://api.jup.ag" || BigInt(params.amount) <= 0n || params.inputMint === params.outputMint) throw new Error("Invalid swap request");
    const priorityLamports = solAmountToLamports(params.priorityFee ?? this.options.defaultPriorityFee ?? "0");
    const quoteUrl = new URL(`${host}/swap/v2/order`);
    quoteUrl.search = new URLSearchParams({ inputMint: params.inputMint, outputMint: params.outputMint,
      amount: params.amount, slippageBps: String(params.slippageBps), taker: params.wallet,
      excludeRouters: "jupiterz,dflow,okx", broadcastFeeType: "exactFee", priorityFeeLamports: priorityLamports }).toString();
    const quote = await requestJson(quoteUrl, { method: "GET", headers });
    if (quote.inputMint !== params.inputMint || quote.outputMint !== params.outputMint || quote.inAmount !== params.amount ||
        quote.swapMode !== "ExactIn" || quote.slippageBps !== params.slippageBps || !(BigInt(quote.otherAmountThreshold) > 0n) ||
        BigInt(quote.otherAmountThreshold) < BigInt(quote.outAmount) * BigInt(10000 - params.slippageBps) / 10000n) throw new Error("Invalid Jupiter quote");
    if (!quote.transaction || !quote.requestId || quote.taker !== params.wallet || quote.router !== "metis") throw new Error("Missing Jupiter order");
    const transaction = VersionedTransaction.deserialize(Buffer.from(quote.transaction, "base64"));
    const msg = transaction.message;
    const programs = msg.compiledInstructions.map(ix => msg.staticAccountKeys[ix.programIdIndex]?.toBase58());
    if (msg.header.numRequiredSignatures !== 1 || !msg.staticAccountKeys[0].equals(keypair.publicKey) ||
        !programs.includes("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4") ||
        !Number.isSafeInteger(Number(quote.lastValidBlockHeight)) || quote.prioritizationFeeLamports !== Number(priorityLamports)) throw new Error("Unexpected Jupiter transaction");
    const simulation = await connection.simulateTransaction(transaction, { sigVerify: false, commitment: "processed" })
      .catch(() => { throw new Error("Helius simulation unavailable"); });
    if (simulation.value.err !== null) throw new Error("Swap simulation failed");
    transaction.sign([keypair]);
    const signature = bs58.encode(transaction.signatures[0]);
    let failed = false;
    let outputAmount: string | undefined;
    let outputTokenDecimals: number | undefined;
    try {
      // Both transports must use the exact same signed bytes. Never re-sign on timeout.
      const raw = transaction.serialize();
      const submit = () => connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 12 }).catch(() => undefined);
      void requestJson(`${host}/swap/v2/execute`, { method: "POST", headers,
        body: JSON.stringify({ requestId: quote.requestId, signedTransaction: Buffer.from(raw).toString("base64") })
      }).catch(() => undefined);
      const deadline = Date.now() + 100000;
      let nextSend = Date.now() + 1500;
      let nextExpiryCheck = Date.now() + 20000;
      while (true) {
        const receipt = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
        if (receipt?.meta) {
          failed = receipt.meta.err !== null;
          if (!failed && params.outputMint !== SOL) {
            const owned = (b: { owner?: string; mint: string }) => b.owner === params.wallet && b.mint === params.outputMint;
            const post = receipt.meta.postTokenBalances?.filter(owned) ?? [];
            const pre = receipt.meta.preTokenBalances?.filter(owned) ?? [];
            const sum = (rows: typeof post) => rows.reduce((n, b) => n + BigInt(b.uiTokenAmount.amount), 0n);
            const delta = sum(post) - sum(pre);
            if (delta <= 0n) throw new Error();
            outputAmount = delta.toString();
            outputTokenDecimals = post[0].uiTokenAmount.decimals;
          }
          break;
        }
        if (Date.now() >= deadline) throw new Error();
        if (Date.now() >= nextExpiryCheck) {
          nextExpiryCheck = Date.now() + 4000;
          const valid = await connection.isBlockhashValid(msg.recentBlockhash, { commitment: "finalized" }).catch(() => null);
          if (valid?.value === false && await connection.getBlockHeight("finalized") > Number(quote.lastValidBlockHeight)) {
            const history = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
            if (history.context.slot >= valid.context.slot && history.value[0] === null) {
              failed = true;
              break;
            }
          }
        }
        if (Date.now() >= nextSend) {
          nextSend = Date.now() + 3000;
          void submit();
        }
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    } catch {
      throw new UncertainOrderError("Check Jupiter signature before retrying " + signature);
    }
    if (failed) throw new Error("Swap failed or expired " + signature);
    return { status: "confirmed", confirmed: true, txHash: signature, inputAmount: params.amount, outputAmount, outputTokenDecimals,
      outputToken: params.outputMint, inputTokenDecimals: params.inputTokenDecimals, stdout: signature, stderr: "", confirmationMs: Date.now() - started };
  }

  private connection(): Connection {
    if (this.options.dryRun) throw new Error("Cannot query a wallet balance during dry-run");
    const rpc = requiredEnv(this.options.rpcUrlEnv);
    if (!rpc.startsWith("https://")) throw new Error("HTTPS RPC required");
    return new Connection(rpc, { commitment: "confirmed", disableRetryOnRateLimit: true,
      fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(6000), redirect: "error" }) });
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name} for Jupiter execution`);
  return value;
}

function readKeypair(value: string, envName: string): Keypair {
  try {
    if (value.trim().startsWith("[")) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(value) as number[]));
    return Keypair.fromSecretKey(bs58.decode(value));
  } catch {
    throw new Error(`${envName} must be a base58 Solana secret key or JSON byte array`);
  }
}

function solAmountToLamports(value: string): string {
  const normalized = value.trim().replace(/\s*SOL$/i, "");
  if (!/^\d+(\.\d+)?$/.test(normalized)) throw new Error(`Invalid SOL amount: ${value}`);
  const [whole, fraction = ""] = normalized.split(".");
  if (fraction.length > 9) throw new Error(`SOL amount has more than 9 decimal places: ${value}`);
  return (BigInt(whole) * 1_000_000_000n + BigInt((fraction + "000000000").slice(0, 9))).toString();
}

async function requestJson(url: string | URL, init: RequestInit): Promise<any> {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(init.method === "POST" ? 90000 : 6000) });
  const text = await response.text();
  let payload: any;
  try { payload = JSON.parse(text); } catch { payload = text; }
  if (!response.ok) throw new Error(`Jupiter API ${response.status}`);
  return payload;
}

export { solAmountToLamports };
