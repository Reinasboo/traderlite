import Database from "better-sqlite3";
import type { DetectedToken, ExitReason, MarketSnapshot, Position, TradeIntent, TradeStatus } from "../domain.js";

export class TraderDatabase {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.migrate();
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

  hasDuplicate(token: DetectedToken, windowSeconds: number): boolean {
    const since = Date.now() - windowSeconds * 1000;
    const row = this.db.prepare(
      `select id from token_reservations
       where chain = ? and contract = ? and created_at >= ?
       limit 1`
    ).get(token.chain, token.contract, since);
    return Boolean(row);
  }

  reserveToken(token: DetectedToken, messageId: string): boolean {
    try {
      const result = this.db.prepare(`
        insert into token_reservations (chain, contract, message_id, status, created_at)
        values (?, ?, ?, 'reserved', ?)
      `).run(token.chain, token.contract, messageId, Date.now());
      return result.changes > 0;
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE")) {
        return false;
      }
      throw error;
    }
  }

  markTokenReservation(token: DetectedToken, status: "bought" | "failed" | "rejected", txHash?: string, error?: string): void {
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

  openPosition(intent: TradeIntent, entryPriceUsd: number, txHash?: string, tokenQuantity?: number): number {
    const investmentUsd = tokenQuantity !== undefined ? entryPriceUsd * tokenQuantity : undefined;
    const result = this.db.prepare(`
      insert into positions (
        chain, contract, trader_username, trader_id, entry_price_usd, current_price_usd,
        peak_price_usd, amount, token_quantity, investment_usd, remaining_pct, status,
        entry_tx_hash, pnl_pct, pnl_usd, realized_pnl_pct, realized_pnl_usd, exit_strategy_json,
        tp5_taken, tp7_taken, trailing_active, opened_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 100, 'open', ?, 0, 0, 0, 0, ?, 0, 0, 0, ?)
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
      Date.now()
    );

    return Number(result.lastInsertRowid);
  }

  openPositions(): Position[] {
    const rows = this.db.prepare("select * from positions where status = 'open' order by opened_at asc").all() as DbPosition[];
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
      set current_price_usd = ?, peak_price_usd = ?, pnl_pct = ?, pnl_usd = ?, updated_at = ?
      where id = ?
    `).run(market.priceUsd, peakPrice, pnlPct, pnlUsd ?? null, Date.now(), position.id);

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

  recordExit(position: Position, reason: ExitReason, requestedSellPct: number, txHash?: string, error?: string): void {
    const actualSellPct = Math.min(position.remainingPct, requestedSellPct);
    const remainingPct = error ? position.remainingPct : Math.max(0, position.remainingPct - actualSellPct);
    const closed = !error && remainingPct <= 0.0001;
    const realizedPnlPct = position.realizedPnlPct + (position.pnlPct * (actualSellPct / 100));
    const realizedPnlUsd = (position.realizedPnlUsd ?? 0) + ((position.pnlUsd ?? 0) * (actualSellPct / Math.max(position.remainingPct, 1)));

    this.db.prepare(`
      insert into exits (position_id, reason, sell_pct, tx_hash, error, created_at)
      values (?, ?, ?, ?, ?, ?)
    `).run(position.id, reason, actualSellPct, txHash ?? null, error ?? null, Date.now());

    if (error) return;

    this.db.prepare(`
      update positions
      set remaining_pct = ?,
          status = ?,
          exit_tx_hash = coalesce(?, exit_tx_hash),
          closed_at = case when ? then ? else closed_at end,
          realized_pnl_pct = ?,
          realized_pnl_usd = ?,
          pnl_usd = case when ? then 0 else pnl_usd end,
          tp5_taken = case when ? = 'take_profit_5x' then 1 else tp5_taken end,
          tp7_taken = case when ? = 'take_profit_7x' then 1 else tp7_taken end,
          trailing_active = case when ? = 'take_profit_5x' then 1 else trailing_active end,
          updated_at = ?
      where id = ?
    `).run(
      remainingPct,
      closed ? "closed" : "open",
      txHash ?? null,
      closed ? 1 : 0,
      Date.now(),
      realizedPnlPct,
      realizedPnlUsd,
      closed ? 1 : 0,
      reason,
      reason,
      reason,
      Date.now(),
      position.id
    );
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
    const todayTrades = this.db.prepare("select count(*) as count from trades where created_at >= ?").get(dayStart.getTime()) as { count: number };
    const openPositions = this.db.prepare("select count(*) as count from positions where status = 'open'").get() as { count: number };
    const closedPositions = this.db.prepare("select count(*) as count from positions where status = 'closed'").get() as { count: number };
    const realizedPnl = this.db.prepare("select coalesce(sum(realized_pnl_pct), 0) as value from positions").get() as { value: number };
    const realizedPnlUsd = this.db.prepare("select coalesce(sum(realized_pnl_usd), 0) as value from positions").get() as { value: number };
    const open = (this.db.prepare("select * from positions where status = 'open' order by pnl_pct desc").all() as DbPosition[]).map(positionFromRow);
    const closed = (this.db.prepare("select * from positions where status = 'closed' order by closed_at desc limit 100").all() as DbPosition[]).map(positionFromRow);
    const trades = this.db.prepare("select * from trades order by created_at desc limit 100").all() as DbTrade[];
    const exits = this.db.prepare("select * from exits order by created_at desc limit 100").all() as DbExit[];
    const eventRows = this.db.prepare(`
      select type, payload_json, created_at
      from events
      where type in (
        'contract_message_observed',
        'contract_message_skipped',
        'approved_token_message_detected',
        'history_contract_observed',
        'startup_recovery_contract_detected',
        'trade_submission_started',
        'trade_executed',
        'trade_failed',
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
    const messageRows = this.recentTelegramMessages(chatIds);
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
      return this.db.prepare("select * from telegram_messages order by observed_at desc limit 500").all() as DbTelegramMessage[];
    }

    const placeholders = filters.map(() => "?").join(", ");
    return this.db.prepare(`
      select * from telegram_messages
      where chat_id in (${placeholders})
      order by coalesce(message_at, observed_at) desc, observed_at desc
      limit 500
    `).all(...filters) as DbTelegramMessage[];
  }

  private migrate(): void {
    this.db.exec(`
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

    addColumnIfMissing(this.db, "positions", "token_quantity", "real");
    addColumnIfMissing(this.db, "positions", "investment_usd", "real");
    addColumnIfMissing(this.db, "positions", "pnl_usd", "real");
    addColumnIfMissing(this.db, "positions", "realized_pnl_usd", "real not null default 0");
    addColumnIfMissing(this.db, "positions", "exit_strategy_json", "text");
    addColumnIfMissing(this.db, "telegram_messages", "message_at", "integer");
  }
}

interface DbPosition {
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
    tp5Taken: Boolean(row.tp5_taken),
    tp7Taken: Boolean(row.tp7_taken),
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

function addColumnIfMissing(db: Database.Database, table: string, column: string, definition: string): void {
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
  if (filters.size === 0) return events;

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
