import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection, Keypair, TransactionMessage, TransactionInstruction, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { JupiterExecutor, UncertainOrderError } from "../src/execution/jupiter.js";
import type { Position } from "../src/domain.js";
import bs58 from "bs58";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it.each(["confirmed", "failed", "timeout", "simulation", "expired", "rebroadcast", "wrong fee"])("handles Jupiter sell %s", async outcome => {
  const signer = Keypair.generate();
  const wallet = signer.publicKey.toBase58();
  const mint = Keypair.generate().publicKey.toBase58();
  vi.stubEnv("TEST_SIGNER", JSON.stringify([...signer.secretKey])).stubEnv("TEST_RPC", "https://rpc.invalid")
    .stubEnv("TEST_API", "mock").stubEnv("GMGN_ALLOW_AUTOMATED_TRADES", "true");
  const tx = new VersionedTransaction(new TransactionMessage({
    payerKey: signer.publicKey, recentBlockhash: mint,
    instructions: [new TransactionInstruction({ keys: [], programId: new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4") })]
  }).compileToV0Message());
  let signed: string | undefined;
  const api = vi.fn(async (url, init) => {
    if (typeof url === "string") {
      signed = JSON.parse(init.body).signedTransaction;
      return Response.json({status:"Success"});
    }
    return Response.json({ ...Object.fromEntries(url.searchParams), slippageBps: 2000, inAmount: "600", swapMode: "ExactIn",
      outAmount: "100", otherAmountThreshold: "80", requestId: "mock", router: "metis",
      transaction: Buffer.from(tx.serialize()).toString("base64"), lastValidBlockHeight: "123",
      prioritizationFeeLamports: outcome === "wrong fee" ? 500 : 1000000 });
  });
  vi.stubGlobal("fetch", api);
  vi.spyOn(Connection.prototype, "getParsedTokenAccountsByOwner").mockResolvedValue({ value: [
    { account: { data: { parsed: { info: { tokenAmount: { amount: "1000", decimals: 2 } } } } } }
  ] } as never);
  vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue({value:{err:outcome === "simulation" ? {} : null}} as never);
  const send = vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(async raw => {
    if (outcome === "timeout") throw new Error("network");
    return bs58.encode(VersionedTransaction.deserialize(Uint8Array.from(raw)).signatures[0]);
  });
  vi.spyOn(Connection.prototype, "isBlockhashValid").mockImplementation(async function(this: Connection) {
    this.getBlockHeight = async () => 150;
    return {context:{slot:200}, value:outcome === "rebroadcast"};
  });
  vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({context:{slot:201},value:[null]});
  let first = true;
  vi.spyOn(Connection.prototype, "getTransaction").mockImplementation(async () => {
    if (first && ["timeout","expired","rebroadcast"].includes(outcome)) {
      first = false;
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + (outcome === "timeout" ? 110000 : 25000));
      return null;
    }
    return {meta:{err:outcome === "failed" ? {} : null}} as never;
  });
  const executor = new JupiterExecutor({ enabled: true, dryRun: false, apiHost: "https://api.jup.ag", privateKeyEnv: "TEST_SIGNER",
    apiKeyEnv: "TEST_API", rpcUrlEnv: "TEST_RPC", defaultPriorityFee: "0.001 SOL" });
  const result = executor.sell({chain:"solana", contract:mint, slippageBps:2000, tokenQuantity:10, remainingPct:100} as Position, 60, wallet);
  if (outcome === "confirmed" || outcome === "rebroadcast") await expect(result).resolves.toMatchObject({confirmed:true,inputAmount:"600"});
  else if (outcome === "wrong fee") await expect(result).rejects.toThrow(/Unexpected/);
  else await expect(result).rejects.toThrow(outcome === "timeout" ? UncertainOrderError : /failed/);
  expect(Object.fromEntries(api.mock.calls[0][0].searchParams)).toMatchObject({slippageBps:"2000",broadcastFeeType:"exactFee",priorityFeeLamports:"1000000"});
  expect(Boolean(signed)).toBe(!["simulation","wrong fee"].includes(outcome));
  expect(send).toHaveBeenCalledTimes(outcome === "rebroadcast" ? 1 : 0);
  if (outcome === "rebroadcast") expect(Buffer.from(send.mock.calls[0][0]).toString("base64")).toBe(signed);
});
import { GmgnExecutor } from "../src/execution/gmgn.js";

describe("Jupiter swap routing", () => {
  it("converts SOL to lamports without floating point drift", async () => {
    const { solAmountToLamports } = await import("../src/execution/jupiter.js");
    expect(solAmountToLamports("0.06 SOL")).toBe("60000000");
    expect(solAmountToLamports("1 SOL")).toBe("1000000000");
  });

  it("keeps dry-run swaps offline and marks them as Jupiter", async () => {
    const executor = new GmgnExecutor({
      path: "gmgn-cli", dryRun: true, walletAddress: "dry-run-wallet",
      apiKeyEnv: "GMGN_API_KEY", privateKeyEnv: "GMGN_PRIVATE_KEY", executionMode: "cli",
      apiHost: "https://openapi.gmgn.ai", orderPollAttempts: 0, orderPollIntervalMs: 1,
      defaultSlippageBps: 2000, defaultPriorityFee: "0.0001 SOL", attachExitOrders: true,
      exitStrategy: { stop_loss_pct: -60, first_take_profit_multiple: 4, second_take_profit_multiple: 10, take_profit_sell_pct: 60, second_take_profit_sell_pct: 50, trailing_stop_enabled: false, trailing_drawdown_pct: -50, momentum_take_profit_enabled: false, momentum_min_multiple: 5, momentum_negative_change_5m_pct: -15 },
      jupiter: { enabled: true, apiHost: "https://api.jup.ag", apiKeyEnv: "JUPITER_API_KEY", rpcUrlEnv: "HELIUS_RPC_URL", privateKeyEnv: "JUPITER_PRIVATE_KEY", dryRun: true }
    });
    const result = await executor.buy({
      token: { chain: "solana", contract: "So11111111111111111111111111111111111111112", source: "raw", original: "SOL" },
      trader: { username: "test" }, amount: "0.06 SOL", slippageBps: 2000, priorityFee: "0.0001 SOL", delayMs: 0,
      exitStrategy: { stop_loss_pct: -60, first_take_profit_multiple: 4, second_take_profit_multiple: 10, take_profit_sell_pct: 60, second_take_profit_sell_pct: 50, trailing_stop_enabled: false, trailing_drawdown_pct: -50, momentum_take_profit_enabled: false, momentum_min_multiple: 5, momentum_negative_change_5m_pct: -15 }, messageId: "1", receivedAt: Date.now()
    });
    expect(result.confirmed).toBe(true);
    expect(result.status).toBe("dry-run-jupiter");
    expect(result.stdout).toContain("amount=60000000");
  });
});
