import { describe, expect, it } from "vitest";
import { assertGmgnSigningKey, GmgnExecutor } from "../src/execution/gmgn.js";
import type { TradeIntent } from "../src/domain.js";

describe("GmgnExecutor", () => {
  it("returns a confirmed dry-run buy receipt", async () => {
    const gmgn = new GmgnExecutor({
      path: "gmgn-cli",
      dryRun: true,
      walletAddress: "dry-run-wallet",
      apiKeyEnv: "GMGN_API_KEY",
      privateKeyEnv: "GMGN_PRIVATE_KEY",
      executionMode: "cli",
      apiHost: "https://openapi.gmgn.ai",
      orderPollAttempts: 0,
      orderPollIntervalMs: 1
    });

    const intent: TradeIntent = {
      token: {
        chain: "solana",
        contract: "4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump",
        source: "raw",
        original: "4Nd1mY2WED5Mwwq8oHba7ioLcz3nE5aQHhYw8zDGpump"
      },
      trader: { username: "TraderOne" },
      amount: "0.05 SOL",
      slippageBps: 500,
      priorityFee: "0.002 SOL",
      delayMs: 0,
      messageId: "1",
      receivedAt: Date.now()
    };

    const result = await gmgn.buy(intent);
    expect(result.confirmed).toBe(true);
    expect(result.status).toBe("dry-run");
    expect(result.stdout).toContain("--priority-fee 0.002");
    expect(result.stdout).not.toContain("--yes");
  });

  it("rejects Solana wallet keys as GMGN signing keys", () => {
    expect(() => assertGmgnSigningKey("2sWSoKhmeEMWq8Z7aApC3BfXyS6piKp4CYiKNZ62n1a9aSxJ7oQgjFoAgou5gsdSb9wvbtsEvXafEdma7dDBZRuy"))
      .toThrow(/PEM format/);
  });

  it("accepts GMGN PEM signing keys", () => {
    expect(() => assertGmgnSigningKey("-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n")).not.toThrow();
  });
});
