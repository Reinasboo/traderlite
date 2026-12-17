import type { AppConfig } from "../config.js";
import type { Chain, DetectedToken, MarketSnapshot } from "../domain.js";

export function nativeUnits(amount: string, chain: Chain): string {
  const currency = chain === "solana" ? "SOL" : chain === "bsc" ? "BNB" : "ETH";
  const decimals = chain === "solana" ? 9 : 18;
  const match = /^(\d+)(?:\.(\d+))?\s*(SOL|ETH|BNB)$/i.exec(amount.trim());
  if (!match || match[3].toUpperCase() !== currency || (match[2]?.length ?? 0) > decimals) {
    throw new Error("Expected a " + currency + " amount with at most " + decimals + " decimal places");
  }
  const units = BigInt(match[1] + (match[2] ?? "").padEnd(decimals, "0"));
  if (!units) throw new Error("Amount must be positive");
  return units.toString();
}

export function needsMarketCheck(risk: AppConfig["risk"]): boolean {
  return Boolean(risk.min_liquidity || risk.max_market_cap || risk.blacklist_developers?.length);
}

export function rejectionReason(config: AppConfig, token: DetectedToken, amount?: string, market?: MarketSnapshot | null): string | null {
  const risk = config.risk;
  const matches = (a: string, b: string) => token.chain === "solana" ? a === b : a.toLowerCase() === b.toLowerCase();
  if (risk.blacklist_tokens.some(a => matches(a, token.contract))) return "Token is blacklisted.";
  if (amount !== undefined) {
    try {
      const size = nativeUnits(amount, token.chain);
      if (risk.max_position_size && BigInt(size) > BigInt(nativeUnits(risk.max_position_size, token.chain))) {
        return "Maximum position size exceeded";
      }
    } catch (error) {
      return String(error);
    }
  }
  if (risk.min_liquidity && (market?.liquidityUsd == null || market.liquidityUsd < risk.min_liquidity)) return "Insufficient or unknown liquidity";
  if (risk.max_market_cap && (market?.marketCapUsd == null || market.marketCapUsd > risk.max_market_cap)) return "Excessive or unknown market cap";
  if (risk.blacklist_developers?.length && (!market?.developer || risk.blacklist_developers.some(a => matches(a, market.developer!)))) {
    return "Blacklisted or unknown developer";
  }
  return null;
}
