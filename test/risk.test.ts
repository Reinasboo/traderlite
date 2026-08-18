import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import { rejectionReason } from "../src/worker/risk.js";

describe("rejectionReason", () => {
  it("does not reject EVM tokens because GMGN supports EVM chains", () => {
    const config = {
      gmgn: { wallet_address: "7YP7ZuRTzumpyJ67ccqrB3pPSCEKkcFP6DQWkyQKg1LN" },
      risk: { blacklist_tokens: [] }
    } as unknown as AppConfig;

    expect(rejectionReason(config, {
      chain: "ethereum",
      contract: "0x1111111111111111111111111111111111111111",
      source: "raw",
      original: "0x1111111111111111111111111111111111111111"
    })).toBeNull();
  });
});
