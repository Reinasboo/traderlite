import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { assertGmgnSigningKey, GmgnExecutor, normalizeGmgnPrivateKey } from "../src/execution/gmgn.js";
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

  it("rejects missing GMGN signing keys", () => {
    expect(() => assertGmgnSigningKey(""))
      .toThrow(/gmgn-cli config/i);
  });

  it("accepts GMGN CLI generated signing keys", () => {
    expect(() => assertGmgnSigningKey("gmgn_cli_generated_private_key_fixture_do_not_use")).not.toThrow();
  });

  it("normalizes quoted escaped PEM keys copied into hosted env vars", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const railwayValue = `"${pem.replace(/\n/g, "\\n")}"`;
    const normalized = normalizeGmgnPrivateKey(railwayValue);

    expect(normalized).toContain("-----BEGIN PRIVATE KEY-----");
    expect(normalized).not.toMatch(/^"/);
    expect(() => assertGmgnSigningKey(railwayValue)).not.toThrow();
  });
});
