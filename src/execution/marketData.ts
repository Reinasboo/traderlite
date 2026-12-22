import type { MarketSnapshot } from "../domain.js";

export class MarketGate {
  private until = 0;
  private next = 0;
  private queue = Promise.resolve();
  private pending = 0;

  async read<T>(request: () => Promise<T>): Promise<T> {
    if (this.until > Date.now()) throw new Error("GMGN rate limit cooldown");
    if (this.pending >= 6) throw new Error("GMGN request queue full");
    this.pending++;
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      if (this.until > Date.now()) throw new Error("GMGN rate limit cooldown");
      const delay = this.next - Date.now();
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      this.next = Date.now() + 1050;
      try {
        const result = await request();
        if (this.until) console.info("GMGN market data resumed");
        this.until = 0;
        return result;
      } catch (error) {
        const err = error as { status?: number; resetAtUnix?: number; apiError?: string };
        if (err?.status === 429) {
          const banned = err.apiError?.includes("BANNED");
          const reset = Number(err.resetAtUnix);
          const serverTime = Number.isFinite(reset) ? reset * (reset > 1e12 ? 1 : 1000) : 0;
          this.until = Math.max(Date.now() + (banned ? 300000 : 10000), serverTime) + 3000;
          console.warn("GMGN HTTP 429. Requests paused until", new Date(this.until).toISOString());
          throw new Error("GMGN HTTP 429");
        }
        throw new Error("GMGN request failed");
      }
    } finally {
      this.pending--;
      release();
    }
  }
}

export async function jupiterPrice(contract: string, key: string): Promise<MarketSnapshot | null> {
  const url = new URL("https://api.jup.ag/price/v3");
  url.searchParams.set("ids", contract);
  const result = await fetch(url, { headers: { "x-api-key": key }, redirect: "error", signal: AbortSignal.timeout(3000) });
  if (!result.ok) throw new Error("Jupiter price HTTP " + result.status);
  const row = (await result.json() as Record<string, {usdPrice:number; liquidity:number}>)[contract];
  if (!Number.isFinite(row?.usdPrice) || row.usdPrice <= 0) return null;
  return { chain: "solana", contract, priceUsd: row.usdPrice, sampledAt: Date.now(),
    liquidityUsd: Number.isFinite(row.liquidity) && row.liquidity > 0 ? row.liquidity : undefined, priceSource: "jupiter" };
}
