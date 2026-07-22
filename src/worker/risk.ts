import type { AppConfig } from "../config.js";
import type { DetectedToken, MarketSnapshot } from "../domain.js";

export function rejectionReason(config: AppConfig, token: DetectedToken): string | null {
  const blacklist = new Set(config.risk.blacklist_tokens.map((address) => address.toLowerCase()));
  if (blacklist.has(token.contract.toLowerCase())) {
    return "Token is blacklisted.";
  }

  return null;
}

export function marketRejectionReason(config: AppConfig, market: MarketSnapshot | null): string | null {
  if (!market) {
    return "Unable to verify market cap from GMGN. Buy rejected.";
  }

  if (market.marketCapUsd === undefined) {
    return "GMGN market snapshot did not include market cap. Buy rejected.";
  }

  if (market.marketCapUsd > config.risk.max_market_cap) {
    return `Market cap $${market.marketCapUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })} is above the $${config.risk.max_market_cap.toLocaleString("en-US", { maximumFractionDigits: 0 })} limit.`;
  }

  if (config.risk.min_liquidity !== undefined && market.liquidityUsd !== undefined && market.liquidityUsd < config.risk.min_liquidity) {
    return `Liquidity $${market.liquidityUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })} is below the $${config.risk.min_liquidity.toLocaleString("en-US", { maximumFractionDigits: 0 })} minimum.`;
  }

  return null;
}
