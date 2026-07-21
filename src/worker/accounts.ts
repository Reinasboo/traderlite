import type { AppConfig } from "../config.js";
import type { TraderIdentity } from "../domain.js";

export function findApprovedAccount(config: AppConfig, trader: TraderIdentity): AppConfig["approved_accounts"][number] | null {
  return config.approved_accounts.find((account) => {
    if (!account.enabled) return false;
    if (account.telegram_id && trader.telegramId && String(account.telegram_id) === trader.telegramId) return true;
    if (account.username && trader.username && normalize(account.username) === normalize(trader.username)) return true;
    if (account.display_name && trader.displayName && account.display_name.toLowerCase() === trader.displayName.toLowerCase()) return true;
    return false;
  }) ?? null;
}

function normalize(username: string): string {
  return username.replace(/^@/, "").toLowerCase();
}
