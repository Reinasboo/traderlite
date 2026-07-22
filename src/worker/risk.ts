import type { AppConfig } from "../config.js";
import type { DetectedToken } from "../domain.js";

export function rejectionReason(config: AppConfig, token: DetectedToken): string | null {
  const blacklist = new Set(config.risk.blacklist_tokens.map((address) => address.toLowerCase()));
  if (blacklist.has(token.contract.toLowerCase())) {
    return "Token is blacklisted.";
  }

  return null;
}
