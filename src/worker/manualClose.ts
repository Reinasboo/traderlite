import type { Position } from "../domain.js";

// Match both sides by wallet, mint and transaction. Transfers have no sale proceeds.
export function matchManualSales(position: Position, balance: number, rows: unknown[], recorded: Set<string>) {
  if (!position.wallet || !position.entryTxHash || !position.tokenQuantity) return;
  const activity = rows.map(objectFrom).filter(a => a.wallet === position.wallet &&
    objectFrom(a.token).address === position.contract && typeof a.tx_hash === "string" && a.tx_hash &&
    Number(a.token_amount) > 0 && Number.isFinite(Number(a.token_amount)) &&
    Number.isSafeInteger(Number(a.timestamp)) && Number(a.timestamp) > 0);
  const buy = activity.find(a => a.event_type === "buy" && a.tx_hash === position.entryTxHash);
  if (!buy || Math.abs(Number(buy.token_amount) - position.tokenQuantity) > position.tokenQuantity * 1e-8) return;
  const entry = (Number(buy.cost_usd) + Number(buy.gas_usd ?? 0)) / position.tokenQuantity;
  if (!Number.isFinite(entry) || entry <= 0) return;
  const fills = activity.filter(a => a.event_type === "sell" && Number(a.timestamp) >= Number(buy.timestamp)
    && !recorded.has(String(a.tx_hash))).map(a => ({
      signature: String(a.tx_hash), time: Number(a.timestamp) * 1000, quantity: Number(a.token_amount),
      price: (Number(a.cost_usd) - Number(a.gas_usd ?? 0)) / Number(a.token_amount)
    })).sort((a,b) => a.time - b.time);
  const expected = position.tokenQuantity * position.remainingPct / 100;
  if (!fills.length || new Set(fills.map(f => f.signature)).size !== fills.length ||
      fills.some(f => !Number.isFinite(f.price) || f.price <= 0) ||
      Math.abs(expected - balance - fills.reduce((n,f) => n + f.quantity, 0)) > expected * 1e-8) return;
  return { entry, fills };
}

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
  const decimal = numberFrom(data.decimal);
  if (decimal !== undefined && data.wallet_address && data.token_address && numberFrom(data.balance) !== undefined) {
    return numberFrom(data.balance)! / 10 ** decimal;
  }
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
