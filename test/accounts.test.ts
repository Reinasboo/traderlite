import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import { findApprovedAccount } from "../src/worker/accounts.js";

const config = {
  approved_accounts: [
    { username: "TraderOne", enabled: true, profile: {} },
    { telegram_id: "42", enabled: true, profile: {} },
    { display_name: "Whale Alpha", enabled: false, profile: {} }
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
});
