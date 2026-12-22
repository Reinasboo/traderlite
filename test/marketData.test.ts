import { afterEach, expect, it, vi } from "vitest";
import { MarketGate, jupiterPrice } from "../src/execution/marketData.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("blocks queued and subsequent reads until GMGN reset then recovers", async () => {
  vi.useFakeTimers();
  const gate = new MarketGate();
  const read = vi.fn().mockRejectedValueOnce({status:429, apiError:"RATE_LIMIT_BANNED_MAX",
    resetAtUnix:Date.now()/1000+310}).mockResolvedValue("ok");
  await Promise.allSettled([gate.read(read),gate.read(read)]);
  await vi.advanceTimersByTimeAsync(311000);
  await expect(gate.read(read)).rejects.toThrow("cooldown");
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await gate.read(read)).toBe("ok");
});

it("only uses a valid fallback price for the requested mint", async () => {
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({one:{usdPrice:1.25},two:{usdPrice:-1}})));
  expect(await jupiterPrice("one","key")).toMatchObject({priceSource:"jupiter",priceUsd:1.25});
  expect(await jupiterPrice("two","key")).toBeNull();
  expect(await jupiterPrice("three","key")).toBeNull();
});
