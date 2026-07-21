import type { Chain, DetectedToken } from "../domain.js";

const SOLANA_ADDRESS = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;
const EVM_ADDRESS = /\b0x[a-fA-F0-9]{40}\b/g;
const URL_PATTERN = /https?:\/\/[^\s)]+/g;

const LINK_SOURCES: Array<{ host: string; source: DetectedToken["source"] }> = [
  { host: "pump.fun", source: "pump.fun" },
  { host: "gmgn.ai", source: "gmgn" },
  { host: "photon-sol.tinyastro.io", source: "photon" },
  { host: "dexscreener.com", source: "dexscreener" },
  { host: "birdeye.so", source: "birdeye" }
];

export function detectTokens(message: string): DetectedToken[] {
  const tokens = new Map<string, DetectedToken>();

  for (const url of message.match(URL_PATTERN) ?? []) {
    const token = tokenFromUrl(url);
    if (token) {
      tokens.set(`${token.chain}:${token.contract}`, token);
    }
  }

  for (const contract of message.match(SOLANA_ADDRESS) ?? []) {
    const key = `solana:${contract}`;
    if (!tokens.has(key)) {
      tokens.set(key, { chain: "solana", contract, source: "raw", original: contract });
    }
  }

  for (const contract of message.match(EVM_ADDRESS) ?? []) {
    const chain = inferEvmChain(message);
    const key = `${chain}:${contract.toLowerCase()}`;
    if (tokens.has(key)) {
      continue;
    }

    tokens.set(key, {
      chain,
      contract: contract.toLowerCase(),
      source: "raw",
      original: contract
    });
  }

  return [...tokens.values()];
}

function tokenFromUrl(rawUrl: string): DetectedToken | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  const match = LINK_SOURCES.find((source) => url.hostname.includes(source.host));
  if (!match) {
    return null;
  }

  const text = decodeURIComponent(`${url.pathname} ${url.search}`);
  const solana = text.match(SOLANA_ADDRESS)?.[0];
  if (solana) {
    return { chain: "solana", contract: solana, source: match.source, original: rawUrl };
  }

  const evm = text.match(EVM_ADDRESS)?.[0]?.toLowerCase();
  if (evm) {
    return { chain: inferEvmChain(text), contract: evm, source: match.source, original: rawUrl };
  }

  return null;
}

function inferEvmChain(text: string): Chain {
  const normalized = text.toLowerCase();
  if (normalized.includes("base")) return "base";
  if (normalized.includes("bsc") || normalized.includes("bnb")) return "bsc";
  return "ethereum";
}
