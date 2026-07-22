import { describe, expect, it } from "vitest";
import { marketRejectionReason } from "../src/worker/risk.js";
import type { AppConfig } from "../src/config.js";
import type { MarketSnapshot } from "../src/domain.js";

const config = {
  risk: {
    max_market_cap: 2_000_000,
    blacklist_tokens: [],
    blacklist_developers: []
  }
} as unknown as AppConfig;

function market(marketCapUsd: number): MarketSnapshot {
  return {
    chain: "solana",
    contract: "token",
    priceUsd: 0.001,
    marketCapUsd,
    sampledAt: Date.now()
  };
}

describe("market risk checks", () => {
  it("rejects tokens above the max market cap", () => {
    expect(marketRejectionReason(config, market(2_000_001))).toMatch(/above the \$2,000,000 limit/);
  });

  it("allows tokens at or below the max market cap", () => {
    expect(marketRejectionReason(config, market(2_000_000))).toBeNull();
    expect(marketRejectionReason(config, market(500_000))).toBeNull();
  });

  it("rejects when market cap cannot be verified", () => {
    expect(marketRejectionReason(config, null)).toMatch(/unable to verify market cap/i);
    expect(marketRejectionReason(config, {
      chain: "solana",
      contract: "token",
      priceUsd: 0.001,
      sampledAt: Date.now()
    })).toMatch(/did not include market cap/i);
  });
});
