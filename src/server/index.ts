import { createServer } from "node:http";
import { loadConfig } from "../config.js";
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
  return {
    bot: {
      mode: config.gmgn.dry_run ? "dry-run" : "live",
      telegramGroups: config.telegram.groups.filter((group) => group.enabled).length,
      approvedAccounts: config.approved_accounts.filter((account) => account.enabled).length,
      gmgn: config.gmgn.dry_run ? "dry-run" : "live",
      wallet: maskAddress(config.gmgn.wallet_address || process.env.GMGN_WALLET_ADDRESS)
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
      amount: account.profile.amount ?? config.trade.default_amount,
      slippageBps: account.profile.slippage_bps ?? config.trade.default_slippage_bps,
      delayMs: account.profile.delay_ms ?? config.trade.default_delay_ms,
      priorityFee: account.profile.priority_fee ?? config.trade.default_priority_fee
    })),
    strategy: config.trade.exit_strategy,
    ...db.monitoringSnapshot()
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
    :root { color-scheme: dark; --bg:#07090d; --panel:#0f141c; --panel2:#151b25; --line:#263143; --text:#dce5f1; --muted:#8492a6; --green:#19d38b; --red:#ff5b6b; --amber:#f4b84a; --cyan:#67d8ff; }
    * { box-sizing: border-box; }
    body { margin:0; background:radial-gradient(circle at top left,rgba(103,216,255,.08),transparent 34%), linear-gradient(180deg,#080b11,#05070a 45%); color:var(--text); font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif; }
    .shell { display:grid; grid-template-columns:232px 1fr; min-height:100vh; }
    aside { border-right:1px solid var(--line); background:linear-gradient(180deg,#0b1017,#070a0f); padding:20px 14px; position:sticky; top:0; height:100vh; }
    .brand { padding:6px 10px; font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.12em; }
    .brand strong { display:block; margin-top:8px; color:var(--text); font-size:22px; letter-spacing:0; text-transform:none; line-height:1.05; }
    .railmeta { margin:18px 10px; padding:12px; background:#0b121a; border:1px solid var(--line); font-size:12px; color:var(--muted); }
    .nav { margin-top:18px; display:grid; gap:6px; font-size:13px; color:var(--muted); }
    .nav span { padding:10px 11px; border-left:2px solid transparent; }
    .nav span:first-child { color:var(--cyan); border-color:var(--cyan); background:#0d1720; }
    header { border-bottom:1px solid var(--line); padding:18px 24px; display:flex; justify-content:space-between; gap:16px; align-items:center; background:rgba(12,16,23,.86); backdrop-filter:blur(10px); position:sticky; top:0; z-index:2; }
    h1 { margin:0; font-size:22px; letter-spacing:0; }
    .muted { color:var(--muted); }
    .status { display:flex; gap:10px; align-items:center; font-size:13px; padding:8px 10px; border:1px solid var(--line); background:#0a1018; }
    .dot { width:8px; height:8px; border-radius:50%; background:var(--green); box-shadow:0 0 18px rgba(25,211,139,.7); }
    .metrics { display:grid; grid-template-columns:repeat(8, minmax(130px,1fr)); gap:1px; background:var(--line); padding:1px; overflow:auto; }
    .metric, .panel { background:var(--panel); }
    .metric { padding:17px 16px; min-width:142px; }
    .label { color:var(--muted); font-size:11px; text-transform:uppercase; }
    .value { font-size:25px; font-weight:720; margin-top:8px; letter-spacing:0; }
    .workspace { padding:22px; display:grid; gap:22px; }
    .grid { display:grid; grid-template-columns:minmax(0,1.35fr) minmax(360px,.65fr); gap:22px; }
    .panel { border:1px solid var(--line); min-width:0; box-shadow:0 18px 70px rgba(0,0,0,.22); background:linear-gradient(180deg,var(--panel),#0b1017); }
    .panel h2 { margin:0; padding:13px 16px; border-bottom:1px solid var(--line); font-size:13px; text-transform:uppercase; color:#edf4ff; display:flex; justify-content:space-between; }
    .panel h2::after { content:"LIVE"; color:var(--muted); font-size:10px; font-weight:500; border:1px solid var(--line); padding:2px 6px; }
    table { width:100%; border-collapse:collapse; font-size:13px; min-width:720px; }
    th { color:var(--muted); text-transform:uppercase; font-size:11px; text-align:left; }
    th, td { padding:12px 16px; border-top:1px solid var(--line); white-space:nowrap; }
    tbody tr:hover { background:rgba(103,216,255,.035); }
    .scroll { overflow:auto; max-height:410px; }
    .green { color:var(--green); } .red { color:var(--red); } .amber { color:var(--amber); }
    .pill { display:inline-flex; align-items:center; padding:4px 8px; border:1px solid var(--line); background:#0a1018; font-size:12px; color:var(--muted); }
    .pill.on { color:var(--green); border-color:rgba(25,211,139,.35); background:rgba(25,211,139,.08); }
    .empty { padding:42px 16px; color:var(--muted); text-align:center; border-top:1px solid var(--line); }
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
          <div class="panel"><h2>Logs</h2><div class="scroll" id="logs"></div></div>
        </section>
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
    function metric(label, value, meta, cls = "") { return '<div class="metric"><div class="label">' + esc(label) + '</div><div class="value ' + cls + '">' + esc(value) + '</div><div class="muted">' + esc(meta) + '</div></div>'; }
    function positions(rows, empty) {
      if (!rows.length) return '<div class="empty">' + esc(empty) + '</div>';
      return '<table><thead><tr><th>Token</th><th>Trader</th><th>Entry</th><th>Current</th><th>PnL</th><th>Remaining</th><th>Plan</th><th>Opened</th></tr></thead><tbody>' + rows.map(p =>
        '<tr><td>' + esc(short(p.contract)) + '</td><td>' + esc(p.traderUsername || '-') + '</td><td>' + esc(money(p.entryPriceUsd)) + '</td><td>' + esc(money(p.currentPriceUsd)) + '</td><td class="' + (p.pnlPct >= 0 ? 'green' : 'red') + '">' + esc(pnl(p.status === 'closed' ? p.realizedPnlUsd : p.pnlUsd, p.status === 'closed' ? p.realizedPnlPct : p.pnlPct)) + '</td><td>' + esc(Number(p.remainingPct).toFixed(1)) + '%</td><td class="muted">' + esc((p.tp5Taken ? '5x done' : '5x pending') + ' / ' + (p.tp7Taken ? '7x done' : '7x pending') + ' / ' + (p.trailingActive ? 'trail on' : 'trail off')) + '</td><td>' + esc(time(p.openedAt)) + '</td></tr>'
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
        const res = await fetch('/api/monitor', { cache: 'no-store' });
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
        $('strategy').innerHTML = compact([
          { k:'Initial Stop', v:data.strategy.stop_loss_pct + '%' },
          { k:'TP 1', v:data.strategy.first_take_profit_multiple + 'x, sell ' + data.strategy.take_profit_sell_pct + '%' },
          { k:'TP 2', v:data.strategy.second_take_profit_multiple + 'x, sell ' + data.strategy.take_profit_sell_pct + '%' },
          { k:'Trailing', v:data.strategy.trailing_drawdown_pct + '% after TP 1' },
          { k:'Momentum', v:data.strategy.momentum_take_profit_enabled ? 'Enabled, minimum ' + data.strategy.momentum_min_multiple + 'x' : 'Disabled' }
        ], [['k','Rule'], ['v','Value']]);
        $('exits').innerHTML = compact(data.exits || [], [['created_at','Time'], ['position_id','Position'], ['reason','Reason'], ['sell_pct','Sell %'], ['tx_hash','Tx']]);
        $('trades').innerHTML = compact(data.trades || [], [['created_at','Time'], ['trader_username','Trader'], ['chain','Chain'], ['contract','Contract'], ['status','Status']]);
        $('accounts').innerHTML = compact(data.approvedAccounts || [], [['enabled','On'], ['username','Username'], ['telegramId','Telegram ID'], ['displayName','Display'], ['amount','Buy'], ['slippageBps','Slip bps'], ['delayMs','Delay'], ['priorityFee','Priority']]);
        $('groups').innerHTML = compact(data.groups || [], [['enabled','On'], ['title','Title'], ['id','Identifier'], ['resolvable','Resolvable']]);
        $('logs').innerHTML = (data.events || []).map(e => '<div style="padding:12px 16px;border-top:1px solid var(--line)"><strong>' + esc(e.type) + '</strong><span class="muted" style="float:right">' + esc(time(e.created_at)) + '</span><pre>' + esc(e.payload_json) + '</pre></div>').join('');
      } catch (err) {
        $('status').textContent = 'Monitor Degraded';
      }
    }
    load();
    setInterval(load, 3000);
  </script>
</body>
</html>`;
