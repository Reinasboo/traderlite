import { createServer } from "node:http";
import { loadConfig, profileForAccount } from "../config.js";
import { requireDashboardAuth } from "./auth.js";
import { TraderDatabase } from "../store/database.js";

const config = loadConfig();
const db = new TraderDatabase(config.database.path);
const port = Number(process.env.PORT ?? 3000);

const server = createServer((request, response) => {
  if (request.method !== "GET") {
    response.writeHead(405, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "monitoring server is read-only" }));
    return;
  }

  if (!requireDashboardAuth(config, request, response)) {
    return;
  }

  if (request.url?.startsWith("/api/monitor")) {
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(monitorPayload()));
    return;
  }

  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(dashboardHtml);
});

server.listen(port, () => {
  console.log(`Read-only monitoring dashboard listening on http://localhost:${port}`);
});

function monitorPayload() {
  const activeGroupIds = config.telegram.groups.filter((group) => group.enabled).map((group) => group.id);
  return {
    bot: {
      mode: config.gmgn.dry_run ? "dry-run" : "live",
      telegramGroups: config.telegram.groups.filter((group) => group.enabled).length,
      approvedAccounts: config.approved_accounts.filter((account) => account.enabled).length,
      gmgn: config.gmgn.dry_run ? "dry-run" : "live",
      wallet: maskAddress(config.gmgn.wallet_address || process.env.GMGN_WALLET_ADDRESS),
      chainWallets: {
        solana: maskAddress(config.gmgn.wallet_addresses.solana || config.gmgn.wallet_address || process.env.GMGN_SOLANA_WALLET_ADDRESS || process.env.GMGN_WALLET_ADDRESS),
        ethereum: maskAddress(config.gmgn.wallet_addresses.ethereum || process.env.GMGN_ETHEREUM_WALLET_ADDRESS || config.gmgn.wallet_address || process.env.GMGN_WALLET_ADDRESS),
        base: maskAddress(config.gmgn.wallet_addresses.base || process.env.GMGN_BASE_WALLET_ADDRESS || config.gmgn.wallet_address || process.env.GMGN_WALLET_ADDRESS),
        bsc: maskAddress(config.gmgn.wallet_addresses.bsc || process.env.GMGN_BSC_WALLET_ADDRESS || config.gmgn.wallet_address || process.env.GMGN_WALLET_ADDRESS)
      }
    },
    groups: config.telegram.groups.map((group) => ({
      id: group.id,
      title: group.title ?? String(group.id),
      enabled: group.enabled,
      resolvable: typeof group.id === "number" || /^-?\d+$/.test(String(group.id)) || String(group.id).startsWith("@") || String(group.id).includes("t.me/")
    })),
    approvedAccounts: config.approved_accounts.map((account) => ({
      username: account.username,
      telegramId: account.telegram_id,
      displayName: account.display_name,
      enabled: account.enabled,
      amount: profileForAccount(config, account).amount,
      slippageBps: profileForAccount(config, account).slippage_bps,
      delayMs: profileForAccount(config, account).delay_ms,
      priorityFee: profileForAccount(config, account).priority_fee,
      strategy: profileForAccount(config, account).exit_strategy
    })),
    strategy: config.trade.exit_strategy,
    ...db.monitoringSnapshot(activeGroupIds)
  };
}

function maskAddress(address?: string): string {
  if (!address) {
    return "not configured";
  }

  if (address.length <= 12) {
    return `${address.slice(0, 3)}...`;
  }

  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

const dashboardHtml = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Telegram Alpha Copy Trader</title>
  <style>
    :root { color-scheme: dark; --bg:#07090d; --panel:#10151d; --panel2:#151b25; --line:#293445; --text:#e7edf7; --muted:#9aa7ba; --green:#20d18b; --red:#ff6174; --amber:#f0bd55; --cyan:#6dd6ff; --blue:#8ba7ff; }
    * { box-sizing: border-box; }
    body { margin:0; background:linear-gradient(180deg,#0b0f16,#06080d 44%,#05070a); color:var(--text); font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif; }
    .shell { display:grid; grid-template-columns:260px 1fr; min-height:100vh; }
    aside { border-right:1px solid var(--line); background:#080d13; padding:22px 16px; position:sticky; top:0; height:100vh; }
    .brand { padding:6px 10px; font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.12em; }
    .brand strong { display:block; margin-top:8px; color:var(--text); font-size:22px; letter-spacing:0; text-transform:none; line-height:1.05; }
    .railmeta { margin:18px 10px; padding:12px; background:#101720; border:1px solid var(--line); border-radius:8px; font-size:12px; color:var(--muted); line-height:1.5; }
    .nav { margin-top:18px; display:grid; gap:6px; font-size:13px; color:var(--muted); }
    .nav span { padding:10px 11px; border-left:2px solid transparent; border-radius:0 6px 6px 0; }
    .nav span:first-child { color:var(--cyan); border-color:var(--cyan); background:#0e1822; }
    header { border-bottom:1px solid var(--line); padding:18px 24px; display:flex; justify-content:space-between; gap:16px; align-items:center; background:rgba(12,16,23,.86); backdrop-filter:blur(10px); position:sticky; top:0; z-index:2; }
    h1 { margin:0; font-size:22px; letter-spacing:0; }
    .muted { color:var(--muted); }
    .status { display:flex; gap:10px; align-items:center; font-size:13px; padding:8px 10px; border:1px solid var(--line); border-radius:8px; background:#0a1018; }
    .dot { width:8px; height:8px; border-radius:50%; background:var(--green); box-shadow:0 0 18px rgba(25,211,139,.7); }
    .metrics { display:grid; grid-template-columns:repeat(8, minmax(140px,1fr)); gap:1px; background:var(--line); padding:1px; overflow:auto; }
    .metric, .panel { background:var(--panel); }
    .metric { padding:17px 16px; min-width:142px; }
    .label { color:var(--muted); font-size:11px; text-transform:uppercase; }
    .value { font-size:25px; font-weight:720; margin-top:8px; letter-spacing:0; }
    .workspace { padding:22px; display:grid; gap:22px; }
    .grid { display:grid; grid-template-columns:minmax(0,1.35fr) minmax(360px,.65fr); gap:22px; }
    .panel { border:1px solid var(--line); border-radius:8px; min-width:0; overflow:hidden; background:linear-gradient(180deg,var(--panel),#0b1017); }
    .panel h2 { margin:0; padding:13px 16px; border-bottom:1px solid var(--line); font-size:13px; text-transform:uppercase; color:#edf4ff; display:flex; justify-content:space-between; }
    .panel h2::after { content:"LIVE"; color:var(--muted); font-size:10px; font-weight:500; border:1px solid var(--line); padding:2px 6px; }
    table { width:100%; border-collapse:collapse; font-size:13px; min-width:720px; }
    th { color:var(--muted); text-transform:uppercase; font-size:11px; text-align:left; }
    th, td { padding:12px 16px; border-top:1px solid var(--line); white-space:nowrap; }
    tbody tr:hover { background:rgba(103,216,255,.035); }
    .scroll { overflow:auto; max-height:410px; }
    .green { color:var(--green); } .red { color:var(--red); } .amber { color:var(--amber); }
    .pill { display:inline-flex; align-items:center; padding:4px 8px; border:1px solid var(--line); border-radius:999px; background:#0a1018; font-size:12px; color:var(--muted); }
    .pill.on { color:var(--green); border-color:rgba(25,211,139,.35); background:rgba(25,211,139,.08); }
    .empty, .error { padding:42px 16px; color:var(--muted); text-align:center; border-top:1px solid var(--line); }
    .error { color:var(--red); }
    .skeleton { padding:16px; display:grid; gap:10px; border-top:1px solid var(--line); }
    .bar { height:14px; border-radius:999px; background:linear-gradient(90deg,#111a24,#1b2735,#111a24); background-size:200% 100%; animation:pulse 1.2s ease-in-out infinite; }
    @media (prefers-reduced-motion: reduce) { .bar { animation:none; } }
    @keyframes pulse { from { background-position:200% 0; } to { background-position:-200% 0; } }
    pre { margin:0; white-space:pre-wrap; word-break:break-word; color:var(--muted); font-size:12px; }
    @media (max-width: 1100px) { .shell { grid-template-columns:1fr; } aside { display:none; } .workspace { padding:16px; } .grid { grid-template-columns:1fr; } header { align-items:flex-start; flex-direction:column; } }
  </style>
</head>
<body>
  <div class="shell">
    <aside>
      <div class="brand">Alpha Terminal<strong>Copy Trader</strong></div>
      <div class="railmeta">Read-only dashboard. Execution belongs to the worker process.</div>
      <div class="nav"><span>Monitor</span><span>Open Trades</span><span>Closed Trades</span><span>Whitelist</span><span>Logs</span></div>
    </aside>
    <main>
      <header>
        <div><h1>Telegram Alpha Copy Trader</h1><div class="muted">Read-only execution and PnL monitoring</div></div>
        <div class="status"><span class="dot"></span><span id="status">Loading</span></div>
      </header>
      <section class="metrics" id="metrics"></section>
      <div class="workspace">
        <section class="grid">
          <div class="panel"><h2>Open Trades</h2><div class="scroll" id="open"></div></div>
          <div class="panel"><h2>Exit Strategy</h2><div id="strategy"></div></div>
        </section>
        <section class="grid">
          <div class="panel"><h2>Approved Traders</h2><div class="scroll" id="accounts"></div></div>
          <div class="panel"><h2>Monitored Groups</h2><div class="scroll" id="groups"></div></div>
        </section>
        <section class="grid">
          <div class="panel"><h2>Closed Trades</h2><div class="scroll" id="closed"></div></div>
          <div class="panel"><h2>Exit Executions</h2><div class="scroll" id="exits"></div></div>
        </section>
        <section class="grid">
          <div class="panel"><h2>Trades</h2><div class="scroll" id="trades"></div></div>
          <div class="panel"><h2>Telegram Feed</h2><div class="scroll" id="messages"></div></div>
        </section>
        <section class="panel"><h2>Logs</h2><div class="scroll" id="logs"></div></section>
      </div>
    </main>
  </div>
  <script>
    const $ = (id) => document.getElementById(id);
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
    const short = (value) => !value ? "-" : String(value).length > 16 ? String(value).slice(0,7) + "..." + String(value).slice(-6) : String(value);
    const time = (value) => value ? new Date(value).toLocaleTimeString() : "-";
    const money = (value) => Number(value || 0) >= 1 ? "$" + Number(value).toFixed(4) : "$" + Number(value || 0).toPrecision(4);
    const pnl = (usd, pct) => (usd === null || usd === undefined || Number.isNaN(Number(usd)) ? "-" : money(usd)) + " / " + Number(pct || 0).toFixed(1) + "%";
    const strategyText = (s) => !s ? '-' : 'TP ' + s.first_take_profit_multiple + 'x / ' + s.take_profit_sell_pct + '%, SL ' + s.stop_loss_pct + '%';
    const planText = (p) => strategyText(p.exitStrategy) + (p.trailingActive ? ' / trail on' : '');
    const skeleton = () => '<div class="skeleton"><div class="bar"></div><div class="bar" style="width:78%"></div><div class="bar" style="width:54%"></div></div>';
    function metric(label, value, meta, cls = "") { return '<div class="metric"><div class="label">' + esc(label) + '</div><div class="value ' + cls + '">' + esc(value) + '</div><div class="muted">' + esc(meta) + '</div></div>'; }
    function positions(rows, empty) {
      if (!rows.length) return '<div class="empty">' + esc(empty) + '</div>';
      return '<table><thead><tr><th>Token</th><th>Trader</th><th>Entry</th><th>Current</th><th>PnL</th><th>Remaining</th><th>Plan</th><th>Opened</th></tr></thead><tbody>' + rows.map(p =>
        '<tr><td>' + esc(short(p.contract)) + '</td><td>' + esc(p.traderUsername || '-') + '</td><td>' + esc(money(p.entryPriceUsd)) + '</td><td>' + esc(money(p.currentPriceUsd)) + '</td><td class="' + (p.pnlPct >= 0 ? 'green' : 'red') + '">' + esc(pnl(p.status === 'closed' ? p.realizedPnlUsd : p.pnlUsd, p.status === 'closed' ? p.realizedPnlPct : p.pnlPct)) + '</td><td>' + esc(Number(p.remainingPct).toFixed(1)) + '%</td><td class="muted">' + esc(planText(p)) + '</td><td>' + esc(time(p.openedAt)) + '</td></tr>'
      ).join('') + '</tbody></table>';
    }
    function compact(rows, columns) {
      if (!rows.length) return '<div class="empty">No records yet.</div>';
      return '<table><thead><tr>' + columns.map(c => '<th>' + esc(c[1]) + '</th>').join('') + '</tr></thead><tbody>' + rows.map(row =>
        '<tr>' + columns.map(c => '<td>' + format(c[0], row[c[0]]) + '</td>').join('') + '</tr>'
      ).join('') + '</tbody></table>';
    }
    function format(key, value) {
      if (value === null || value === undefined || value === '') return '-';
      if (typeof value === 'boolean') return value ? '<span class="pill on">Yes</span>' : '<span class="pill">No</span>';
      if (key.endsWith('_at')) return esc(time(value));
      if (key.includes('tx') || key === 'contract') return esc(short(value));
      return esc(value);
    }
    async function load() {
      try {
        if (!$('metrics').innerHTML) {
          $('metrics').innerHTML = Array.from({length:8}).map(() => '<div class="metric"><div class="bar"></div><div class="bar" style="margin-top:14px;width:62%"></div></div>').join('');
          ['open','strategy','accounts','groups','closed','exits','trades','messages','logs'].forEach(id => $(id).innerHTML = skeleton());
        }
        const res = await fetch('/api/monitor', { cache: 'no-store' });
        if (!res.ok) throw new Error('monitor request failed');
        const data = await res.json();
        const openPnl = (data.open || []).reduce((sum, p) => sum + Number(p.pnlPct || 0), 0);
        const openPnlUsd = (data.open || []).reduce((sum, p) => sum + Number(p.pnlUsd || 0), 0);
        $('status').textContent = 'Monitor Live';
        $('metrics').innerHTML = [
          metric('Mode', data.bot.mode, 'GMGN execution'),
          metric('Groups', data.bot.telegramGroups, 'enabled groups'),
          metric('Accounts', data.bot.approvedAccounts, 'approved traders'),
          metric('Today', data.todayTrades, 'trade records'),
          metric('Open', data.openPositions, 'active positions'),
          metric('Closed', data.closedPositions, 'closed positions'),
          metric('Open PnL', money(openPnlUsd), openPnl.toFixed(1) + '% open', openPnl >= 0 ? 'green' : 'red'),
          metric('Realized', money(data.realizedPnlUsd || 0), Number(data.realizedPnlPct || 0).toFixed(1) + '% realized')
        ].join('');
        $('open').innerHTML = positions(data.open || [], 'No open positions.');
        $('closed').innerHTML = positions(data.closed || [], 'No closed positions.');
        const primaryStrategy = (data.approvedAccounts || [])[0]?.strategy || data.strategy;
        $('strategy').innerHTML = compact([
          { k:'Active Caller Plan', v:strategyText(primaryStrategy) },
          { k:'Second TP', v:primaryStrategy.second_take_profit_multiple ? primaryStrategy.second_take_profit_multiple + 'x' : 'Disabled' },
          { k:'Trailing', v:primaryStrategy.trailing_stop_enabled ? primaryStrategy.trailing_drawdown_pct + '% after TP' : 'Disabled' },
          { k:'Momentum', v:primaryStrategy.momentum_take_profit_enabled ? 'Enabled, minimum ' + primaryStrategy.momentum_min_multiple + 'x' : 'Disabled' }
        ], [['k','Rule'], ['v','Value']]);
        $('exits').innerHTML = compact(data.exits || [], [['created_at','Time'], ['position_id','Position'], ['reason','Reason'], ['sell_pct','Sell %'], ['tx_hash','Tx']]);
        $('trades').innerHTML = compact(data.trades || [], [['created_at','Time'], ['trader_username','Trader'], ['chain','Chain'], ['contract','Contract'], ['status','Status']]);
        $('accounts').innerHTML = compact((data.approvedAccounts || []).map(a => ({ ...a, plan: strategyText(a.strategy) })), [['enabled','On'], ['username','Username'], ['telegramId','Telegram ID'], ['amount','Buy'], ['slippageBps','Slip bps'], ['priorityFee','Priority'], ['plan','Plan']]);
        $('groups').innerHTML = compact(data.groups || [], [['enabled','On'], ['title','Title'], ['id','Identifier'], ['resolvable','Resolvable']]);
        $('messages').innerHTML = renderMessages(data.messages || []);
        $('logs').innerHTML = (data.events || []).map(e => '<div style="padding:12px 16px;border-top:1px solid var(--line)"><strong>' + esc(e.type) + '</strong><span class="muted" style="float:right">' + esc(time(e.created_at)) + '</span><pre>' + esc(e.payload_json) + '</pre></div>').join('');
      } catch (err) {
        $('status').textContent = 'Monitor Degraded';
        ['open','strategy','accounts','groups','closed','exits','trades','messages','logs'].forEach(id => $(id).innerHTML = '<div class="error">Could not load monitor data. Retrying automatically.</div>');
      }
    }
    function renderMessages(rows) {
      if (!rows.length) return '<div class="empty">No Telegram messages observed since this worker/database started.</div>';
      return rows.map(e => {
        let payload = {};
        try { payload = JSON.parse(e.payload_json || '{}'); } catch {}
        const sender = payload.sender || {};
        const name = sender.username || sender.telegramId || sender.displayName || 'unknown';
        const mode = payload.backfill ? 'recent history' : 'live';
        return '<div style="padding:12px 16px;border-top:1px solid var(--line)"><strong>' + esc(name) + '</strong><span class="muted" style="float:right">' + esc(time(e.created_at)) + '</span><pre>' + esc(payload.textPreview || '') + '</pre><div class="muted">group: ' + esc(payload.chatId || '-') + ' / tokens: ' + esc(payload.tokenCount || 0) + ' / message ' + esc(payload.messageId || '-') + ' / ' + esc(mode) + '</div></div>';
      }).join('');
    }
    load();
    setInterval(load, 3000);
  </script>
</body>
</html>`;
