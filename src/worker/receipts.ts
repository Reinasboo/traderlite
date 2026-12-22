import { Connection, PublicKey, type ParsedTransactionWithMeta } from "@solana/web3.js";
import type { Position } from "../domain.js";
import type { TraderDatabase } from "../store/database.js";

export interface Fill {
  signature: string;
  at: number;
  quantity: number;
  lamports: number;
  usd: number;
  deposits?: AccountMovement[];
  slot?: number;
}

export interface AccountMovement { account: string; lamports: number }

// Only count persistent, wallet-funded token accounts. Temporary wrapped SOL
// accounts may be created and closed inside the very same swap.
export function accountMovements(t: ParsedTransactionWithMeta, wallet: string) {
  const meta = t.meta;
  if (!meta || meta.err !== null) return [];
  const instructions = [...t.transaction.message.instructions, ...(meta.innerInstructions ?? []).flatMap(g => g.instructions)];
  const moves: AccountMovement[] = [];
  for (const ix of instructions) {
    if (!("parsed" in ix)) continue;
    const { type, info } = ix.parsed;
    const opening = ix.program === "system" && type === "createAccount" && info.source === wallet;
    const closing = ix.program === "spl-token" && type === "closeAccount" && info.destination === wallet;
    if (!opening && !closing) continue;
    const account = opening ? info.newAccount : info.account;
    const i = t.transaction.message.accountKeys.findIndex(k => k.pubkey.toBase58() === account);
    if (i < 0) continue;
    const rows = opening ? meta.postTokenBalances : meta.preTokenBalances;
    const token = rows?.find(b => b.accountIndex === i && b.owner === wallet);
    if (!token || (opening ? meta.preBalances[i] : meta.postBalances[i]) !== 0) continue;
    const wrapped = token.mint === "So11111111111111111111111111111111111111112";
    const deposit = (opening ? meta.postBalances[i] : meta.preBalances[i]) - (wrapped ? Number(token.uiTokenAmount.amount) : 0);
    if (!Number.isSafeInteger(deposit) || deposit <= 0 || (opening && deposit > info.lamports)) continue;
    moves.push({ account, lamports: opening ? deposit : -deposit });
  }
  return moves;
}

export function walletDelta(t: ParsedTransactionWithMeta, wallet: string, mint: string) {
  const m = t.meta;
  const index = t.transaction.message.accountKeys.findIndex(k => k.signer && k.pubkey.toBase58() === wallet);
  if (!m || m.err !== null || index < 0 || !t.blockTime || !m.preTokenBalances || !m.postTokenBalances) return;
  const amount = (rows: typeof m.preTokenBalances) => rows!.filter(b => b.owner === wallet && b.mint === mint)
    .reduce((sum,b) => sum + BigInt(b.uiTokenAmount.amount), 0n);
  const decimals = [...m.postTokenBalances,...m.preTokenBalances].find(b => b.owner === wallet && b.mint === mint)?.uiTokenAmount.decimals;
  if (decimals === undefined) return;
  const quantity = Number(amount(m.postTokenBalances) - amount(m.preTokenBalances)) / 10 ** decimals;
  const deposits = accountMovements(t, wallet);
  const lamports = m.postBalances[index] - m.preBalances[index] + deposits.reduce((n,d) => n + d.lamports, 0);
  if (!Number.isSafeInteger(lamports) || !Number.isFinite(quantity) || quantity * lamports >= 0) return;
  // Closing an empty token account or sending tokens elsewhere can also refund rent.
  if (quantity < 0 && !m.logMessages?.some(l => /Instruction: (Sell|Swap|Route|SharedAccountsRoute)/i.test(l))) return;
  return { at: t.blockTime * 1000, quantity, lamports, signature: t.transaction.signatures[0], deposits, slot:t.slot };
}

async function solUsd(at: number) {
  const minute = Math.floor(at / 60000) * 60000;
  const url = new URL("https://datapi.jup.ag/v2/charts/So11111111111111111111111111111111111111112");
  url.search = new URLSearchParams({interval:"1_MINUTE",candles:"3",type:"price",currency:"USD",
    from:String(minute-60000),to:String(minute+60000)}).toString();
  const response = await fetch(url, {signal:AbortSignal.timeout(6000), redirect:"error"});
  if (!response.ok) throw new Error("SOL price unavailable");
  const data = await response.json() as {candles:{time:number;open:number}[]};
  const price = data.candles.find(c => c.time === minute / 1000)?.open;
  if (!price || !Number.isFinite(price) || price <= 0) throw new Error("Missing historical SOL price");
  return price;
}

export async function reconcile(p: Position, db: TraderDatabase, rpc: Connection) {
  if (!p.wallet || !p.entryTxHash || !p.tokenQuantity || p.exitPending) return;
  const owner = new PublicKey(p.wallet);
  const lookup = async (signature: string) => {
    const t = await rpc.getParsedTransaction(signature, {commitment:"finalized",maxSupportedTransactionVersion:1});
    if (!t || t.transaction.signatures[0] !== signature) throw new Error("Missing receipt");
    return walletDelta(t, p.wallet!, p.contract);
  };
  const entry = await lookup(p.entryTxHash);
  if (!entry || Math.abs(entry.quantity - p.tokenQuantity) > p.tokenQuantity * 1e-10) return;
  const known = db.recordedSales(p.id);
  const sales: typeof entry[] = [];
  for (const signature of known) {
    const sale = await lookup(signature);
    if (!sale || sale.quantity >= 0 || sale.at < entry.at) return;
    sales.push(sale);
  }
  let balance = p.status === "closed" ? 0 : p.tokenQuantity * p.remainingPct / 100;
  if (p.walletReview) {
    const accounts = await rpc.getParsedTokenAccountsByOwner(owner, {mint:new PublicKey(p.contract)}, "finalized");
    balance = accounts.value.reduce((n,a) => n + Number(a.account.data.parsed.info.tokenAmount.uiAmountString), 0);
    if (!(balance < p.tokenQuantity * p.remainingPct / 100)) return;
    const history = await rpc.getSignaturesForAddress(owner, {until:p.exitTxHash || p.entryTxHash,limit:50}, "finalized");
    for (const h of history.reverse()) {
      if (h.err || known.has(h.signature) || (h.blockTime && h.blockTime * 1000 < entry.at)) continue;
      const sale = await lookup(h.signature);
      if (sale && sale.quantity < 0) {
        sales.push(sale);
        if (Math.abs(sales.reduce((n,s) => n + s.quantity, entry.quantity) - balance) <= entry.quantity * 1e-9) break;
      }
    }
  }
  const remaining = sales.reduce((n,s) => n + s.quantity, entry.quantity);
  if (!Number.isFinite(balance) || Math.abs(remaining - balance) > entry.quantity * 1e-9) return;
  const fills: Fill[] = [];
  for (const delta of [entry,...sales.sort((a,b) => a.at-b.at)]) {
    fills.push({...delta, usd: delta.lamports / 1e9 * await solUsd(delta.at)});
  }
  db.settleReceipts(p, fills, balance);
  console.info("Wallet receipts reconciled", p.id, fills.length);
}

export async function reconcileRefunds(db: TraderDatabase, wallet: string, rpc: Connection) {
  const pending = db.pendingDeposits(wallet);
  if (!pending.length) return;
  const accounts = await rpc.getMultipleAccountsInfo(pending.map(d => new PublicKey(d.account)), "finalized");
  const checked = new Set<string>();
  for (const [i,d] of pending.entries()) {
    if (accounts[i] !== null) continue;
    const history = await rpc.getSignaturesForAddress(new PublicKey(d.account), { until:d.signature, limit:10 }, "finalized");
    for (const h of history) {
      if (h.err || checked.has(h.signature)) continue;
      const t = await rpc.getParsedTransaction(h.signature, {commitment:"finalized",maxSupportedTransactionVersion:1});
      if (!t?.meta || t.meta.err || t.transaction.signatures[0] !== h.signature) continue;
      checked.add(h.signature);
      const idx = t.transaction.message.accountKeys.findIndex(k => k.pubkey.toBase58() === wallet);
      const moves = accountMovements(t, wallet);
      if (idx < 0 || !moves.some(m => m.account === d.account && m.lamports < 0)) continue;
      const net = t.meta.postBalances[idx] - t.meta.preBalances[idx];
      const gross = -moves.reduce((n,m) => n + m.lamports, 0);
      // A standalone cleanup can refund several positions. Count its wallet credit once.
      if (net > 0 && net <= gross && moves.every(m => m.lamports < 0) &&
          !t.meta.logMessages?.some(l => /Instruction: (Sell|Swap|Route|SharedAccountsRoute)/i.test(l))) {
        db.recordRefund(wallet,h.signature,t.slot,moves,net);
      }
      break;
    }
  }
}

export function startReceipts(db: TraderDatabase, wallet: string, endpoint: string) {
  const rpc = new Connection(endpoint,{commitment:"finalized",disableRetryOnRateLimit:true,
    fetch:(url, init)=>fetch(url,{...init,signal:AbortSignal.timeout(7000),redirect:"error"})});
  let nextRefundCheck = 0;
  const run = async () => {
    try {
      for (const p of db.pendingReceipts(wallet)) {
        try { await reconcile(p, db, rpc); }
        catch { console.warn("Wallet receipt check pending", p.id); }
      }
      if (Date.now() >= nextRefundCheck) {
        await reconcileRefunds(db,wallet,rpc);
        nextRefundCheck = Date.now() + 300000;
      }
    } catch { console.warn("Account refund review pending"); }
    finally { setTimeout(run, 15000).unref(); }
  };
  void run();
}
