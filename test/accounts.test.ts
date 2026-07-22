import { describe, expect, it } from "vitest";
import { profileForAccount, type AppConfig } from "../src/config.js";
import { findApprovedAccount } from "../src/worker/accounts.js";

const config = {
  approved_accounts: [
    { username: "TraderOne", enabled: true, profile: {} },
    { telegram_id: "42", enabled: true, profile: {} },
    { display_name: "Whale Alpha", enabled: false, profile: {} },
    { username: "Scoped", groups: [-100123], enabled: true, profile: {} }
  ]
} as AppConfig;

describe("findApprovedAccount", () => {
  it("matches usernames without requiring @", () => {
    expect(findApprovedAccount(config, { username: "@traderone" })?.username).toBe("TraderOne");
  });

  it("matches Telegram IDs", () => {
    expect(findApprovedAccount(config, { telegramId: "42" })?.telegram_id).toBe("42");
  });

  it("ignores disabled accounts", () => {
    expect(findApprovedAccount(config, { displayName: "Whale Alpha" })).toBeNull();
  });

  it("matches group-scoped accounts only inside their configured chat", () => {
    expect(findApprovedAccount(config, { username: "Scoped" }, "-100123")?.username).toBe("Scoped");
    expect(findApprovedAccount(config, { username: "Scoped" }, "-100999")).toBeNull();
  });

  it("inherits the configured 0.001 SOL priority fee for account profiles", () => {
    const fullConfig = {
      trade: {
        default_amount: "0.05 SOL",
        default_slippage_bps: 500,
        default_priority_fee: "0.001 SOL",
        default_delay_ms: 0
      },
      approved_accounts: [{ username: "TraderOne", enabled: true, profile: {} }]
    } as AppConfig;

    expect(profileForAccount(fullConfig, fullConfig.approved_accounts[0]).priority_fee).toBe("0.001 SOL");
  });
});
