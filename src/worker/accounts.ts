import type { AppConfig } from "../config.js";
import type { TraderIdentity } from "../domain.js";

export function findApprovedAccount(config: AppConfig, trader: TraderIdentity, chatId?: string): AppConfig["approved_accounts"][number] | null {
  return config.approved_accounts.find((account) => {
    if (!account.enabled) return false;
    if (!matchesGroupScope(account.groups, chatId)) return false;
    if (account.telegram_id && trader.telegramId && String(account.telegram_id) === trader.telegramId) return true;
    if (account.username && trader.username && normalize(account.username) === normalize(trader.username)) return true;
    if (account.display_name && trader.displayName && account.display_name.toLowerCase() === trader.displayName.toLowerCase()) return true;
    return false;
  }) ?? null;
}

function normalize(username: string): string {
  return username.replace(/^@/, "").toLowerCase();
}

function matchesGroupScope(groups: Array<string | number> | undefined, chatId?: string): boolean {
  if (!groups || groups.length === 0) {
    return true;
  }

  if (!chatId) {
    return false;
  }

  const normalizedChatId = normalizeChatId(chatId);
  return groups.some((group) => normalizeChatId(String(group)) === normalizedChatId);
}

function normalizeChatId(chatId: string): string {
  const trimmed = chatId.trim();
  if (trimmed.startsWith("-100")) return trimmed;
  if (/^\d+$/.test(trimmed)) return `-100${trimmed}`;
  return trimmed.toLowerCase();
}
