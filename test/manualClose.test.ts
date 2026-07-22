import { describe, expect, it } from "vitest";
import { extractTokenBalance, isManuallyClosed } from "../src/worker/manualClose.js";

describe("manual close detection", () => {
  it("detects zero token balance", () => {
    expect(isManuallyClosed({ balance: "0" })).toBe(true);
    expect(isManuallyClosed({ data: { token_balance: 0 } })).toBe(true);
  });

  it("does not detect manual close while balance remains", () => {
    expect(isManuallyClosed({ balance: "12.5" })).toBe(false);
    expect(isManuallyClosed({ data: { raw_amount: "1000", decimals: 3 } })).toBe(false);
  });

  it("stays open when the balance response cannot be interpreted", () => {
    expect(isManuallyClosed({ error: "network" })).toBe(false);
    expect(isManuallyClosed({ tokens: [{ balance: 0 }, { balance: 4 }] })).toBe(false);
  });

  it("extracts single-item list balances", () => {
    expect(extractTokenBalance({ data: { list: [{ amount: "0" }] } })).toBe(0);
  });

  it("detects GMGN portfolio token-balance zero balances", () => {
    expect(isManuallyClosed({
      balances: [{
        wallet_address: "wallet",
        token_address: "token",
        balance: "0",
        decimal: 0,
        height: 434414405,
        tx_index: 0
      }]
    })).toBe(true);
  });
});
