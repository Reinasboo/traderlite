import type { Chain, DetectedToken } from "../domain.js";

const SOLANA_ADDRESS = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;
const EVM_ADDRESS = /\b0x[a-fA-F0-9]{40}\b/g;
const URL_PATTERN = /(?:https?:\/\/)?(?:www\.)?(?:pump\.fun|gmgn\.ai|photon-sol\.tinyastro\.io|dexscreener\.com|birdeye\.so)[^\s)\]}>"']*/gi;
const INVISIBLE_CHARS = /[\u200B-\u200D\uFEFF\u2060]/g;

const LINK_SOURCES: Array<{ host: string; source: DetectedToken["source"] }> = [
  { host: "pump.fun", source: "pump.fun" },
  { host: "gmgn.ai", source: "gmgn" },
  { host: "photon-sol.tinyastro.io", source: "photon" },
  { host: "dexscreener.com", source: "dexscreener" },
  { host: "birdeye.so", source: "birdeye" }
];

export function detectTokens(message: string): DetectedToken[] {
  const tokens = new Map<string, DetectedToken>();
  const normalizedMessage = normalizeMessage(message);

  for (const url of normalizedMessage.match(URL_PATTERN) ?? []) {
    const token = tokenFromUrl(url);
    if (token) {
      tokens.set(`${token.chain}:${token.contract}`, token);
    }
  }

  const plain = normalizedMessage.replace(URL_PATTERN, " ");
  for (const contract of plain.match(SOLANA_ADDRESS) ?? []) {
    const key = `solana:${contract}`;
    if (!tokens.has(key)) {
      tokens.set(key, { chain: "solana", contract, source: "raw", original: contract });
    }
  }

  for (const contract of plain.match(EVM_ADDRESS) ?? []) {
    const chain = inferEvmChain(plain);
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
    url = new URL(rawUrl.match(/^https?:\/\//i) ? rawUrl : `https://${rawUrl}`);
  } catch {
    return null;
  }

  const match = LINK_SOURCES.find((source) => url.hostname === source.host || url.hostname === "www." + source.host);
  if (!match) {
    return null;
  }

  let text: string;
  try { text = decodeURIComponent(url.pathname + " " + url.search); } catch { return null; }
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

function normalizeMessage(message: string): string {
  return message.normalize("NFKC").replace(INVISIBLE_CHARS, "");
}

function inferEvmChain(text: string): Chain {
  const normalized = text.toLowerCase();
  if (/\bbase\b/.test(normalized)) return "base";
  if (/\b(bsc|bnb)\b/.test(normalized)) return "bsc";
  return "ethereum";
}
