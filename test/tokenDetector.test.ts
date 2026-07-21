import { describe, expect, it } from "vitest";
import { detectTokens } from "../src/parser/tokenDetector.js";

describe("detectTokens", () => {
  it("detects raw Solana contracts", () => {
    const tokens = detectTokens("ape this 4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump");
    expect(tokens[0]).toMatchObject({ chain: "solana", source: "raw" });
  });

  it("detects EVM contracts and infers base from text", () => {
    const tokens = detectTokens("base 0x1111111111111111111111111111111111111111");
    expect(tokens[0]).toMatchObject({ chain: "base", contract: "0x1111111111111111111111111111111111111111" });
  });

  it("extracts contracts from pump.fun links", () => {
    const tokens = detectTokens("https://pump.fun/4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump");
    expect(tokens[0]).toMatchObject({ chain: "solana", source: "pump.fun" });
  });
});
