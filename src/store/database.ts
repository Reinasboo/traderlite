import { DatabaseSync } from "node:sqlite";
import type { AccountMovement, Fill } from "../worker/receipts.js";
import type { AppConfig } from "../config.js";
import type { DetectedToken, ExitReason, MarketSnapshot, Position, TradeIntent, TradeStatus } from "../domain.js";

export class TraderDatabase {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("pragma busy_timeout = 5000; pragma journal_mode = WAL");
    this.transaction(() => this.migrate());
  }

  transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  heartbeat(connected: boolean): void {
    this.db.prepare("insert or replace into worker_health (id, connected, seen_at) values (1, ?, ?)").run(Number(connected), Date.now());
  }

  workerOnline(): boolean {
    return Boolean(this.db.prepare("select 1 from worker_health where connected = 1 and seen_at >= ?").get(Date.now() - 30000));
  }

  close(): void {
    this.db.close();
  }

  logEvent(type: string, payload: unknown): void {
    this.db.prepare("insert into events (type, payload_json, created_at) values (?, ?, ?)").run(
      type,
      JSON.stringify(payload),
      Date.now()
    );
  }

  recordTelegramMessage(message: {
    messageId: string;
    chatId: string;
    sender: unknown;
    textPreview: string;
    textLength: number;
    tokenCount: number;
    messageAt?: number;
    backfill?: boolean;
  }): void {
    this.db.prepare(`
      insert into telegram_messages (
        chat_id, message_id, sender_json, text_preview, text_length, token_count,
        message_at, backfill, observed_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(chat_id, message_id) do update set
        sender_json = excluded.sender_json,
        text_preview = excluded.text_preview,
        text_length = excluded.text_length,
        token_count = excluded.token_count,
        message_at = coalesce(excluded.message_at, telegram_messages.message_at),
        backfill = case when telegram_messages.backfill = 0 then 0 else excluded.backfill end,
        observed_at = max(telegram_messages.observed_at, excluded.observed_at)
    `).run(
      message.chatId,
      message.messageId,
      JSON.stringify(message.sender),
      message.textPreview,
      message.textLength,
      message.tokenCount,
      message.messageAt ?? null,
      message.backfill ? 1 : 0,
      Date.now()
    );
  }

  reserveToken(token: DetectedToken, messageId: string): boolean {
    return this.reserveEntry(token, messageId) === null;
  }

  reserveEntry(token: DetectedToken, messageId: string, risk?: AppConfig["risk"], windowSeconds?: number): string | null {
    return this.transaction(() => {
      const key = [token.chain, token.contract];
      const now = Date.now();
      if (windowSeconds) {
        this.db.prepare(`delete from token_reservations where chain=? and contract=?
          and status in ('failed','rejected') and coalesce(updated_at, created_at) <= ?`)
          .run(...key, now - windowSeconds * 1000);
      }
      if (this.db.prepare("select 1 from token_reservations where chain=? and contract=?").get(...key)
          || this.db.prepare("select 1 from positions where chain=? and contract=? and status='open'").get(...key)) {
        return "duplicate";
      }
      const count = (sql: string, ...args: number[]) => Number(this.db.prepare(sql).get(...args)?.n);
      const pending = count("select count(*) n from token_reservations where status in ('reserved','uncertain','unpriced')");
      if (risk?.max_open_positions && pending + count("select count(*) n from positions where status='open'") >= risk.max_open_positions) {
        return "Maximum open positions reached";
      }
      if (risk?.max_daily_trades && count("select count(*) n from token_reservations where status in ('reserved','uncertain')") +
          count("select count(*) n from trades where status='bought' and created_at >= ?", new Date().setHours(0,0,0,0)) >= risk.max_daily_trades) {
        return "Maximum daily buys reached";
      }
      this.db.prepare("insert into token_reservations (chain, contract, message_id, status, created_at) values (?, ?, ?, 'reserved', ?)").run(...key, messageId, now);
      return null;
    });
  }

  markTokenReservation(token: DetectedToken, status: "bought" | "failed" | "rejected" | "uncertain" | "unpriced", txHash?: string, error?: string): void {
    this.db.prepare(`
      update token_reservations
      set status = ?, tx_hash = ?, error = ?, updated_at = ?
      where chain = ? and contract = ?
    `).run(status, txHash ?? null, error ?? null, Date.now(), token.chain, token.contract);
  }

  recordTrade(intent: TradeIntent, status: TradeStatus, txHash?: string, error?: string): number {
    const result = this.db.prepare(`
      insert into trades (
        message_id, trader_username, trader_id, chain, contract, amount, slippage_bps,
        priority_fee, status, tx_hash, error, created_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      intent.messageId,
      intent.trader.username ?? null,
      intent.trader.telegramId ?? null,
      intent.token.chain,
      intent.token.contract,
      intent.amount,
      intent.slippageBps,
      intent.priorityFee,
      status,
      txHash ?? null,
      error ?? null,
      Date.now()
    );

    return Number(result.lastInsertRowid);
  }

  openPosition(intent: TradeIntent, entryPriceUsd: number, txHash?: string, tokenQuantity?: number, nativeExits = false, wallet?: string): number {
    const investmentUsd = tokenQuantity !== undefined ? entryPriceUsd * tokenQuantity : undefined;
    const result = this.db.prepare(`
      insert into positions (
        chain, contract, trader_username, trader_id, entry_price_usd, current_price_usd,
        peak_price_usd, amount, token_quantity, investment_usd, remaining_pct, status,
        entry_tx_hash, pnl_pct, pnl_usd, realized_pnl_pct, realized_pnl_usd, exit_strategy_json,
        tp5_taken, tp7_taken, trailing_active, opened_at, native_exits, wallet, slippage_bps, priority_fee
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 100, 'open', ?, 0, 0, 0, 0, ?, 0, 0, 0, ?, ?, ?, ?, ?)
    `).run(
      intent.token.chain,
      intent.token.contract,
      intent.trader.username ?? null,
      intent.trader.telegramId ?? null,
      entryPriceUsd,
      entryPriceUsd,
      entryPriceUsd,
      intent.amount,
      tokenQuantity ?? null,
      investmentUsd ?? null,
      txHash ?? null,
      JSON.stringify(intent.exitStrategy),
      Date.now(), Number(nativeExits), wallet ?? null, intent.slippageBps, intent.priorityFee
    );

    return Number(result.lastInsertRowid);
  }

  openPositions(): Position[] {
    const rows = this.db.prepare("select * from positions where status = 'open' order by opened_at asc").all() as unknown as DbPosition[];
    return rows.map(positionFromRow);
  }

  updateMarketSnapshot(position: Position, market: MarketSnapshot): void {
    const peakPrice = Math.max(position.peakPriceUsd, market.priceUsd);
    const pnlPct = ((market.priceUsd - position.entryPriceUsd) / position.entryPriceUsd) * 100;
    const pnlUsd = position.tokenQuantity !== undefined
      ? (market.priceUsd - position.entryPriceUsd) * position.tokenQuantity * (position.remainingPct / 100)
      : undefined;
    this.db.prepare(`
      update positions
      set current_price_usd = ?, peak_price_usd = max(peak_price_usd, ?), pnl_pct = ?, pnl_usd = ?, updated_at = ?
      where id = ? and status = 'open' and remaining_pct = ?
    `).run(market.priceUsd, peakPrice, pnlPct, pnlUsd ?? null, Date.now(), position.id, position.remainingPct);

    this.db.prepare(`
      insert into price_snapshots (
        position_id, chain, contract, price_usd, liquidity_usd, market_cap_usd,
        volume_5m_usd, volume_1h_usd, price_change_5m_pct, price_change_1h_pct, created_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      position.id,
      market.chain,
      market.contract,
      market.priceUsd,
      market.liquidityUsd ?? null,
      market.marketCapUsd ?? null,
      market.volume5mUsd ?? null,
      market.volume1hUsd ?? null,
      market.priceChange5mPct ?? null,
      market.priceChange1hPct ?? null,
      market.sampledAt
    );
  }

  claimExit(position: Position): boolean {
    return Number(this.db.prepare(`update positions set exit_pending=1 where id=? and status='open'
      and exit_pending=0 and remaining_pct=?`).run(position.id, position.remainingPct).changes) === 1;
  }

  walletReview(id: number, reason: string | null) {
    this.db.prepare("update positions set wallet_review=? where id=? and status='open'").run(reason, id);
  }

  pendingReceipts(wallet: string): Position[] {
    return (this.db.prepare(`select * from positions p where wallet=? and chain='solana' and native_exits=0
      and entry_tx_hash is not null and token_quantity>0 and exit_pending=0
      and (receipt_version < 2 or investment_sol is null or wallet_review is not null or exists
        (select 1 from exits e where e.position_id=p.id and e.error is null and e.realized_sol is null))`)
      .all(wallet) as unknown as DbPosition[]).map(positionFromRow);
  }

  settleReceipts(p: Position, [buy,...sales]: Fill[], balance: number) {
    this.transaction(() => {
      const row = this.db.prepare("select * from positions where id=?").get(p.id) as unknown as DbPosition;
      if (row.exit_pending || row.remaining_pct !== p.remainingPct || row.status !== p.status ||
          (row.wallet_review ?? undefined) !== p.walletReview || row.entry_tx_hash !== buy.signature) return;
      const exits = this.db.prepare("select * from exits where position_id=? and error is null").all(p.id);
      if (exits.some(e => !sales.some(s => s.signature === e.tx_hash)) ||
          new Set(sales.map(s => s.signature)).size !== sales.length) throw new Error("Ambiguous sale history");
      const cost = -buy.usd, sol = -buy.lamports / 1e9, entry = cost / buy.quantity;
      if (!(cost > 0 && sol > 0 && entry > 0 && balance >= 0 && balance <= buy.quantity)) throw new Error("Invalid cost");
      this.db.prepare("insert into receipt_audit(position_id, prior_json, fills_json, created_at) values (?,?,?,?)")
        .run(p.id, JSON.stringify({row,exits}), JSON.stringify([buy,...sales]), Date.now());
      let usd = 0, proceeds = 0;
      const last = sales.at(-1);
      for (const s of sales) {
        const fraction = -s.quantity / buy.quantity;
        const gain = s.usd - cost * fraction;
        const gainSol = s.lamports / 1e9 - sol * fraction;
        usd += gain;
        proceeds += s.lamports;
        const old = exits.find(e => e.tx_hash === s.signature);
        if (old) {
          this.db.prepare("update exits set sell_pct=?,realized_usd=?,realized_sol=?,created_at=? where id=?")
            .run(fraction*100,gain,gainSol,s.at,old.id);
        } else {
          this.db.prepare("insert into exits(position_id,reason,sell_pct,tx_hash,created_at,realized_usd,realized_sol) values(?,?,?,?,?,?,?)")
            .run(p.id, !balance && s === last ? "manual_close" : "external_sell", fraction*100,s.signature,s.at,gain,gainSol);
        }
      }
      const price = !balance && last ? last.usd / -last.quantity : row.current_price_usd;
      const left = balance / buy.quantity;
      for (const fill of [buy,...sales]) {
        for (const move of fill.deposits ?? []) this.db.prepare(`insert or ignore into account_movements
          (wallet,account,signature,slot,lamports) values(?,?,?,?,?)`)
          .run(row.wallet,move.account,fill.signature,fill.slot!,move.lamports);
      }
      this.db.prepare(`update positions set receipt_version=2, signal_price_usd=coalesce(signal_price_usd,entry_price_usd),
        entry_price_usd=?,investment_usd=?,investment_sol=?,realized_pnl_sol=?,realized_pnl_usd=?,realized_pnl_pct=?,
        remaining_pct=?,status=?,exit_tx_hash=?,closed_at=?,current_price_usd=?,pnl_usd=?,pnl_pct=?,wallet_review=null,updated_at=? where id=?`)
        .run(entry,cost,sol,proceeds/1e9-sol*(1-left),usd,100*usd/cost,left*100,balance ? "open":"closed",
          last?.signature ?? null,balance ? null : last!.at,price,(price-entry)*balance,100*(price/entry-1),Date.now(),p.id);
    });
  }

  pendingDeposits(wallet: string) {
    return this.db.prepare(`select account,signature from account_movements a where wallet=? and lamports>0
      and not exists (select 1 from account_movements b where b.wallet=a.wallet and b.account=a.account
        and b.slot>=a.slot and b.lamports<0) order by slot limit 100`).all(wallet) as unknown as {account:string;signature:string}[];
  }

  recordRefund(wallet:string, signature:string, slot:number, moves:AccountMovement[], net:number) {
    this.transaction(() => {
      const linked = this.db.prepare(`select 1 from account_movements where wallet=? and account=? and slot<=? and lamports=?`);
      if (!moves.length || !moves.every(m => m.lamports < 0 && linked.get(wallet,m.account,slot,-m.lamports))) return;
      for (const m of moves) this.db.prepare(`insert or ignore into account_movements
        (wallet,account,signature,slot,lamports) values(?,?,?,?,?)`).run(wallet,m.account,signature,slot,m.lamports);
      this.db.prepare("insert or ignore into cleanup_credits(signature,net) values(?,?)").run(signature,net);
    });
  }

  accountSummary() {
    const totals = this.db.prepare(`select coalesce(sum(max(lamports,0)),0) funded,
      coalesce(sum(max(-lamports,0)),0) returned,
      (select coalesce(sum(net),0) from cleanup_credits) net,
      (select coalesce(sum(-lamports),0) from account_movements join cleanup_credits using(signature)) gross
      from account_movements`).get()!;
    return {funded:Number(totals.funded), returned:Number(totals.returned), net:Number(totals.net), cleanupCost:Number(totals.gross)-Number(totals.net)};
  }

  recordedSales(id: number) {
    const rows = this.db.prepare("select tx_hash from exits where position_id=? and error is null and tx_hash is not null").all(id);
    return new Set(rows.map(r => String(r.tx_hash)));
  }

  applyManualSales(position: Position, balance: number, entry: number, fills: Array<{signature:string;time:number;quantity:number;price:number}>) {
    this.transaction(() => {
      const quantity = position.tokenQuantity!;
      const correction = (position.entryPriceUsd - entry) * quantity / 100;
      this.db.prepare("update exits set realized_usd=realized_usd+sell_pct*? where position_id=? and error is null").run(correction, position.id);
      this.db.prepare(`update positions set entry_price_usd=?, investment_usd=?, wallet_review=null,
        realized_pnl_usd=realized_pnl_usd+?*(100-remaining_pct),
        realized_pnl_pct=(realized_pnl_usd+?*(100-remaining_pct))*100/? where id=?`)
        .run(entry, entry*quantity, correction, correction, entry*quantity, position.id);
      let current = position;
      for (const [i, fill] of fills.entries()) {
        const close = balance === 0 && i === fills.length - 1;
        const pct = close ? 100 : 100 * fill.quantity / (quantity * current.remainingPct / 100);
        this.writeExit({...current,currentPriceUsd:fill.price}, close ? "manual_close" : "external_sell", pct, fill.signature, undefined, false, fill.time);
        if (!close) current = this.openPositions().find(p => p.id === position.id)!;
      }
    });
  }

  recordExit(position: Position, reason: ExitReason, requestedSellPct: number, txHash?: string, error?: string, uncertain = false, at = Date.now(), awaitReceipt = false): void {
    this.transaction(() => {
      this.writeExit(position, reason, requestedSellPct, txHash, error, uncertain, at);
      if (awaitReceipt && txHash && !error) {
        this.db.prepare("update exits set realized_usd=null where position_id=? and tx_hash=?").run(position.id, txHash);
        this.db.prepare("update positions set realized_pnl_usd=?,realized_pnl_pct=? where id=?")
          .run(position.realizedPnlUsd ?? 0, position.realizedPnlPct, position.id);
      }
    });
  }

  private writeExit(position: Position, reason: ExitReason, requestedSellPct: number, txHash?: string, error?: string, uncertain = false, at = Date.now()): void {
    if (!(requestedSellPct > 0 && requestedSellPct <= 100)) throw new Error("Invalid exit percentage");
      const row = this.db.prepare("select * from positions where id=? and status='open'").get(position.id) as unknown as DbPosition | undefined;
      if (!row || row.remaining_pct !== position.remainingPct) throw new Error("Position changed during exit");
      const sold = row.remaining_pct * requestedSellPct / 100;
      const realized = error || row.token_quantity == null ? null
        : (position.currentPriceUsd - row.entry_price_usd) * row.token_quantity * sold / 100;
      this.db.prepare("insert into exits (position_id, reason, sell_pct, tx_hash, error, created_at, realized_usd) values (?, ?, ?, ?, ?, ?, ?)")
        .run(position.id, reason, sold, txHash ?? null, error ?? null, at, realized);
      if (error) {
        this.db.prepare("update positions set exit_pending=? where id=?").run(Number(uncertain), position.id);
        return;
      }
      const left = row.remaining_pct - sold;
      const closed = requestedSellPct === 100;
      const price = position.currentPriceUsd;
      const change = price - row.entry_price_usd;
      const pct = change / row.entry_price_usd * 100;
      const usd = change * (row.token_quantity ?? 0);
      this.db.prepare(`update positions set remaining_pct=?, status=?, exit_pending=0,
        exit_tx_hash=coalesce(?,exit_tx_hash), closed_at=?, current_price_usd=?, peak_price_usd=max(peak_price_usd,?),
        realized_pnl_pct=realized_pnl_pct+?, realized_pnl_usd=realized_pnl_usd+?, pnl_pct=?, pnl_usd=?,
        tp5_taken=max(tp5_taken,?), tp7_taken=max(tp7_taken,?), momentum_taken=max(momentum_taken,?),
        trailing_active=max(trailing_active,?), updated_at=? where id=?`).run(
        closed ? 0 : left, closed ? "closed" : "open", txHash ?? null, closed ? at : null,
        price, price, pct * sold / 100, usd * sold / 100, pct, row.token_quantity == null ? null : usd * left / 100,
        Number(reason === "first_take_profit"), Number(reason === "second_take_profit"), Number(reason === "momentum_take_profit"),
        Number(reason === "first_take_profit" && position.exitStrategy?.trailing_stop_enabled !== false), Date.now(), position.id
      );
  }

  realizedHistory() {
    return this.db.prepare(`select date(created_at / 1000, 'unixepoch') as day, sum(realized_usd) as usd
      from exits where created_at >= ? and realized_usd is not null group by day order by day`)
      .all(Date.now() - 90 * 86400000);
  }

  monitoringSnapshot(chatIds: Array<string | number> = []): {
    todayTrades: number;
    openPositions: number;
    closedPositions: number;
    realizedPnlPct: number;
    realizedPnlUsd: number;
    open: Position[];
    closed: Position[];
    trades: DbTrade[];
    exits: DbExit[];
    events: Array<{ type: string; payload_json: string; created_at: number }>;
    messages: Array<{ type: string; payload_json: string; created_at: number }>;
  } {
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const todayTrades = this.db.prepare("select count(*) as count from trades where status='bought' and created_at >= ?").get(dayStart.getTime()) as { count: number };
    const openPositions = this.db.prepare("select count(*) as count from positions where status = 'open'").get() as { count: number };
    const closedPositions = this.db.prepare("select count(*) as count from positions where status = 'closed'").get() as { count: number };
    const realizedPnl = this.db.prepare("select coalesce(100 * sum(realized_pnl_usd) / nullif(sum(investment_usd * (100-remaining_pct)/100),0),0) as value from positions").get() as { value: number };
    const realizedPnlUsd = this.db.prepare("select coalesce(sum(realized_pnl_usd), 0) as value from positions").get() as { value: number };
    const open = (this.db.prepare("select * from positions where status = 'open' order by pnl_pct desc").all() as unknown as DbPosition[]).map(positionFromRow);
    const closed = (this.db.prepare("select * from positions where status = 'closed' order by closed_at desc limit 100").all() as unknown as DbPosition[]).map(positionFromRow);
    const lastExit = this.db.prepare("select reason from exits where position_id=? and error is null order by id desc limit 1");
    const pending = this.db.prepare("select 1 from exits where position_id=? and error is null and realized_usd is null limit 1");
    for (const p of [...open, ...closed]) {
      p.lastExitReason = lastExit.get(p.id)?.reason as ExitReason | undefined;
      p.receiptPending = Boolean(pending.get(p.id));
    }
    const trades = this.db.prepare(`select t.*, p.wallet_review, p.status as position_status,
      (select reason from exits where position_id=p.id and error is null order by id desc limit 1) as last_exit
      from trades t left join positions p on p.entry_tx_hash=t.tx_hash and p.contract=t.contract
      order by t.created_at desc limit 100`).all() as unknown as DbTrade[];
    const exits = this.db.prepare("select * from exits order by created_at desc limit 100").all() as unknown as DbExit[];
    const eventRows = this.db.prepare(`
      select type, payload_json, created_at
      from events
      where type in (
        'message_observed',
        'contract_message_observed',
        'contract_message_skipped',
        'approved_token_message_detected',
        'trade_submission_started',
        'trade_executed',
        'trade_failed',
        'trade_uncertain',
        'native_exits_missing',
        'external_sell',
        'position_open_failed',
        'exit_execution_started',
        'exit_executed',
        'exit_failed',
        'manual_close_detected'
      )
      order by created_at desc
      limit 500
    `).all() as Array<{ type: string; payload_json: string; created_at: number }>;
    const events = filterEventsByChat(eventRows, chatIds).slice(0, 100);
    const messageRows = chatIds.length ? this.recentTelegramMessages(chatIds) : [];
    const messages = messageRows.map((row) => ({
      type: "message_observed",
      payload_json: JSON.stringify({
        chatId: row.chat_id,
        messageId: row.message_id,
        sender: parseJsonObject(row.sender_json),
        textPreview: row.text_preview,
        textLength: row.text_length,
        tokenCount: row.token_count,
        messageAt: row.message_at,
        backfill: Boolean(row.backfill)
      }),
      created_at: row.message_at ?? row.observed_at
    }));
    return { todayTrades: todayTrades.count, openPositions: openPositions.count, closedPositions: closedPositions.count, realizedPnlPct: realizedPnl.value, realizedPnlUsd: realizedPnlUsd.value, open, closed, trades, exits, events, messages };
  }

  private recentTelegramMessages(chatIds: Array<string | number>): DbTelegramMessage[] {
    const filters = normalizedChatFilters(chatIds);
    if (filters.length === 0) {
      return this.db.prepare("select * from telegram_messages order by observed_at desc limit 500").all() as unknown as DbTelegramMessage[];
    }

    const placeholders = filters.map(() => "?").join(", ");
    return this.db.prepare(`
      select * from telegram_messages
      where chat_id in (${placeholders})
      order by coalesce(message_at, observed_at) desc, observed_at desc
      limit 500
    `).all(...filters) as unknown as DbTelegramMessage[];
  }

  private migrate(): void {
    this.db.exec(`
      create table if not exists worker_health (id integer primary key, connected integer, seen_at integer);
      create table if not exists trades (
        id integer primary key autoincrement,
        message_id text not null,
        trader_username text,
        trader_id text,
        chain text not null,
        contract text not null,
        amount text not null,
        slippage_bps integer not null,
        priority_fee text not null,
        status text not null,
        tx_hash text,
        error text,
        created_at integer not null
      );

      create index if not exists trades_duplicate_idx on trades(chain, contract, status, created_at);

      create table if not exists token_reservations (
        id integer primary key autoincrement,
        chain text not null,
        contract text not null,
        message_id text not null,
        status text not null,
        tx_hash text,
        error text,
        created_at integer not null,
        updated_at integer,
        unique(chain, contract)
      );

      create index if not exists token_reservations_status_idx on token_reservations(status, created_at);

      create table if not exists events (
        id integer primary key autoincrement,
        type text not null,
        payload_json text not null,
        created_at integer not null
      );

      create table if not exists telegram_messages (
        id integer primary key autoincrement,
        chat_id text not null,
        message_id text not null,
        sender_json text not null,
        text_preview text not null,
        text_length integer not null,
        token_count integer not null,
        message_at integer,
        backfill integer not null default 0,
        observed_at integer not null,
        unique(chat_id, message_id)
      );

      create table if not exists positions (
        id integer primary key autoincrement,
        chain text not null,
        contract text not null,
        trader_username text,
        trader_id text,
        entry_price_usd real not null,
        current_price_usd real not null,
        peak_price_usd real not null,
        amount text not null,
        token_quantity real,
        investment_usd real,
        remaining_pct real not null,
        status text not null,
        entry_tx_hash text,
        exit_tx_hash text,
        pnl_pct real not null default 0,
        pnl_usd real,
        realized_pnl_pct real not null default 0,
        realized_pnl_usd real not null default 0,
        exit_strategy_json text,
        tp5_taken integer not null default 0,
        tp7_taken integer not null default 0,
        trailing_active integer not null default 0,
        opened_at integer not null,
        updated_at integer,
        closed_at integer
      );

      create index if not exists positions_status_idx on positions(status, opened_at);

      create table if not exists exits (
        id integer primary key autoincrement,
        position_id integer not null,
        reason text not null,
        sell_pct real not null,
        tx_hash text,
        error text,
        created_at integer not null
      );

      create table if not exists price_snapshots (
        id integer primary key autoincrement,
        position_id integer not null,
        chain text not null,
        contract text not null,
        price_usd real not null,
        liquidity_usd real,
        market_cap_usd real,
        volume_5m_usd real,
        volume_1h_usd real,
        price_change_5m_pct real,
        price_change_1h_pct real,
        created_at integer not null
      );
    `);

    this.db.exec("create table if not exists receipt_audit(position_id integer, prior_json text, fills_json text, created_at integer)");
    this.db.exec(`create table if not exists account_movements(wallet text, account text, signature text, slot integer,
      lamports integer, primary key(signature,account));
      create table if not exists cleanup_credits(signature text primary key, net integer)`);
    addColumnIfMissing(this.db, "positions", "receipt_version", "integer not null default 0");
    addColumnIfMissing(this.db, "positions", "investment_sol", "real");
    addColumnIfMissing(this.db, "positions", "signal_price_usd", "real");
    addColumnIfMissing(this.db, "positions", "realized_pnl_sol", "real");
    addColumnIfMissing(this.db, "exits", "realized_sol", "real");
    addColumnIfMissing(this.db, "exits", "realized_usd", "real");
    addColumnIfMissing(this.db, "positions", "native_exits", "integer");
    addColumnIfMissing(this.db, "positions", "wallet_review", "text");
    addColumnIfMissing(this.db, "positions", "exit_pending", "integer not null default 0");
    addColumnIfMissing(this.db, "positions", "momentum_taken", "integer not null default 0");
    addColumnIfMissing(this.db, "positions", "wallet", "text");
    addColumnIfMissing(this.db, "positions", "priority_fee", "text");
    addColumnIfMissing(this.db, "positions", "slippage_bps", "integer");
    addColumnIfMissing(this.db, "positions", "token_quantity", "real");
    addColumnIfMissing(this.db, "positions", "investment_usd", "real");
    addColumnIfMissing(this.db, "positions", "pnl_usd", "real");
    addColumnIfMissing(this.db, "positions", "realized_pnl_usd", "real not null default 0");
    addColumnIfMissing(this.db, "positions", "exit_strategy_json", "text");
    addColumnIfMissing(this.db, "telegram_messages", "message_at", "integer");
  }
}

interface DbPosition {
  investment_sol: number | null;
  signal_price_usd: number | null;
  realized_pnl_sol: number | null;
  wallet_review: string | null;
  native_exits: number | null;
  wallet: string | null;
  slippage_bps: number | null;
  priority_fee: string | null;
  exit_pending: number;
  momentum_taken: number;
  id: number;
  chain: Position["chain"];
  contract: string;
  trader_username: string | null;
  trader_id: string | null;
  entry_price_usd: number;
  current_price_usd: number;
  peak_price_usd: number;
  amount: string;
  token_quantity: number | null;
  investment_usd: number | null;
  remaining_pct: number;
  status: Position["status"];
  entry_tx_hash: string | null;
  exit_tx_hash: string | null;
  pnl_pct: number;
  pnl_usd: number | null;
  realized_pnl_pct: number;
  realized_pnl_usd: number;
  exit_strategy_json: string | null;
  tp5_taken: number;
  tp7_taken: number;
  trailing_active: number;
  opened_at: number;
  closed_at: number | null;
}

interface DbTrade {
  id: number;
  trader_username: string | null;
  trader_id: string | null;
  chain: string;
  contract: string;
  amount: string;
  status: string;
  tx_hash: string | null;
  error: string | null;
  created_at: number;
}

interface DbExit {
  id: number;
  position_id: number;
  reason: string;
  sell_pct: number;
  tx_hash: string | null;
  error: string | null;
  created_at: number;
}

function positionFromRow(row: DbPosition): Position {
  return {
    id: row.id,
    chain: row.chain,
    contract: row.contract,
    traderUsername: row.trader_username ?? undefined,
    traderId: row.trader_id ?? undefined,
    entryPriceUsd: row.entry_price_usd,
    investmentSol: row.investment_sol ?? undefined,
    realizedPnlSol: row.realized_pnl_sol ?? undefined,
    signalPriceUsd: row.signal_price_usd ?? undefined,
    currentPriceUsd: row.current_price_usd,
    peakPriceUsd: row.peak_price_usd,
    amount: row.amount,
    tokenQuantity: row.token_quantity ?? undefined,
    investmentUsd: row.investment_usd ?? undefined,
    remainingPct: row.remaining_pct,
    status: row.status,
    entryTxHash: row.entry_tx_hash ?? undefined,
    exitTxHash: row.exit_tx_hash ?? undefined,
    pnlPct: row.pnl_pct,
    pnlUsd: row.pnl_usd ?? undefined,
    realizedPnlPct: row.realized_pnl_pct,
    realizedPnlUsd: row.realized_pnl_usd,
    exitStrategy: parseExitStrategy(row.exit_strategy_json),
    nativeExits: row.native_exits == null ? undefined : Boolean(row.native_exits),
    wallet: row.wallet ?? undefined,
    slippageBps: row.slippage_bps ?? undefined,
    priorityFee: row.priority_fee ?? undefined,
    exitPending: Boolean(row.exit_pending),
    walletReview: row.wallet_review ?? undefined,
    momentumTaken: Boolean(row.momentum_taken),
    firstTargetTaken: Boolean(row.tp5_taken),
    secondTargetTaken: Boolean(row.tp7_taken),
    trailingActive: Boolean(row.trailing_active),
    openedAt: row.opened_at,
    closedAt: row.closed_at ?? undefined
  };
}

interface DbTelegramMessage {
  chat_id: string;
  message_id: string;
  sender_json: string;
  text_preview: string;
  text_length: number;
  token_count: number;
  message_at: number | null;
  backfill: number;
  observed_at: number;
}

function parseExitStrategy(value: string | null): Position["exitStrategy"] {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as Position["exitStrategy"];
  } catch {
    return undefined;
  }
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const columns = db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((entry) => entry.name === column)) {
    return;
  }

  db.exec(`alter table ${table} add column ${column} ${definition}`);
}

function normalizedChatFilters(chatIds: Array<string | number>): string[] {
  const filters = new Set<string>();
  for (const chatId of chatIds) {
    const value = String(chatId).trim();
    if (!value) continue;
    filters.add(value);
    if (value.startsWith("-100")) {
      filters.add(value.slice(4));
    } else if (/^\d+$/.test(value)) {
      filters.add(`-100${value}`);
    }
  }
  return [...filters];
}

function parseJsonObject(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function filterEventsByChat(
  events: Array<{ type: string; payload_json: string; created_at: number }>,
  chatIds: Array<string | number>
): Array<{ type: string; payload_json: string; created_at: number }> {
  const filters = new Set(normalizedChatFilters(chatIds));
  if (filters.size === 0) return [];

  return events.filter((event) => {
    const payload = parseJsonObject(event.payload_json) as { chatId?: unknown };
    if (!payload || payload.chatId === undefined || payload.chatId === null || payload.chatId === "") {
      return true;
    }

    return filters.has(normalizeChatId(String(payload.chatId)));
  });
}

function normalizeChatId(chatId: string): string {
  const trimmed = chatId.trim();
  if (trimmed.startsWith("-100")) return trimmed;
  if (/^\d+$/.test(trimmed)) return `-100${trimmed}`;
  return trimmed.toLowerCase();
}
