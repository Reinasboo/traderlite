import type { Position } from "../domain.js";

export function isManuallyClosed(balanceResponse: unknown): boolean {
  const balance = extractTokenBalance(balanceResponse);
  return balance !== undefined && balance <= 0;
}

export function extractTokenBalance(value: unknown): number | undefined {
  if (Array.isArray(value)) {
    return value.length === 1 ? extractTokenBalance(value[0]) : undefined;
  }

  const root = objectFrom(value);
  const data = objectFrom(root.data ?? root);
  const candidates = [
    data.balance,
    data.amount,
    data.token_balance,
    data.tokenBalance,
    data.ui_amount,
    data.uiAmount,
    data.quantity,
    data.holding_amount,
    data.holdingAmount,
    data.tokenAmount,
    data.token_amount
  ];

  for (const candidate of candidates) {
    const parsed = numberFrom(candidate);
    if (parsed !== undefined) return parsed;
  }

  const raw = numberFrom(data.raw_amount ?? data.rawAmount ?? data.amount_raw ?? data.amountRaw);
  const decimals = numberFrom(data.decimals ?? data.decimal ?? data.token_decimals ?? data.tokenDecimals);
  if (raw !== undefined && decimals !== undefined) {
    return raw / 10 ** decimals;
  }

  const list = firstArray(data, ["list", "tokens", "balances", "holdings", "items"]);
  if (list?.length === 1) {
    return extractTokenBalance(list[0]);
  }

  return undefined;
}

function firstArray(object: Record<string, unknown>, keys: string[]): unknown[] | undefined {
  for (const key of keys) {
    if (Array.isArray(object[key])) {
      return object[key] as unknown[];
    }
  }

  return undefined;
}

export function manualCloseSellPct(position: Position): number {
  return Math.max(0, Math.min(100, position.remainingPct));
}

function objectFrom(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function numberFrom(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().replace(/,/g, "");
  if (!normalized) return undefined;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : undefined;
}
