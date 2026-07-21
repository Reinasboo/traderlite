import type { AppConfig } from "../config.js";
import type { DetectedToken } from "../domain.js";
import { TraderDatabase } from "../store/database.js";

export function rejectionReason(config: AppConfig, db: TraderDatabase, token: DetectedToken): string | null {
  const blacklist = new Set(config.risk.blacklist_tokens.map((address) => address.toLowerCase()));
  if (blacklist.has(token.contract.toLowerCase())) {
    return "Token is blacklisted.";
  }

  if (db.hasDuplicate(token, config.trade.duplicate_window_seconds)) {
    return "Duplicate token inside protection window.";
  }

  return null;
}
