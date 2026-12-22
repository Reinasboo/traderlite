"use strict";

const $ = (id) => document.getElementById(id);
const icons = {
  theme: "M21 12a9 9 0 1 1-9-9 7 7 0 0 0 9 9Z",
  sun: "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0",
  refresh: "M20 10a8 8 0 1 0-1 7M20 4v6h-6",
  pause: "M8 5v14M16 5v14",
  play: "M6 4v16l13-8Z",
  close: "M6 6l12 12M6 18 18 6",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6",
  stack: "m2 7 10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5",
  pulse: "M2 12h5l3-8 4 16 3-8h5",
  arrow: "m9 6 6 6-6 6",
  down: "M18 6 6 18M6 7v11h11",
  up: "M6 18 18 6M7 6h11v11",
  error: "M12 8v5m0 3v.2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0",
  message: "M4 4h16v12H9l-5 4Z",
};
const icon = (name) =>
  `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const short = (v) =>
  !v ? "-" : v.length > 15 ? v.slice(0, 6) + "..." + v.slice(-5) : v;
const label = (s) =>
  s
    .replaceAll("_", " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/^./, (c) => c.toUpperCase());
const tone = (v) => (v > 0 ? "good" : v < 0 ? "bad" : "");
const money = (v) =>
  v == null
    ? "N/A"
    : v.toLocaleString("en-US", {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: Math.abs(v) < 0.01 && v ? 8 : 2,
      });
const pct = (v) => `${v > 0 ? "+" : ""}${Number(v).toFixed(1)}%`;
const time = (t) => new Date(t).toLocaleTimeString("en-GB", { hour12: false });
const date = (t) =>
  new Date(t).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
const stamp = (t) =>
  new Date(t).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
const trader = (p) =>
  p.traderUsername ||
  p.traderId ||
  p.trader_username ||
  p.trader_id ||
  "Unknown";
const profileName = (a) =>
  a.username || a.displayName || a.telegramId || "Unnamed";
const pair = (a, b) =>
  `<strong>${esc(a)}</strong><span class="sub clip">${esc(b)}</span>`;
const empty = (symbol, title, body) =>
  `<div class="empty">${icon(symbol)}<b>${title}</b><p>${body}</p></div>`;
const status = (name, style = "") =>
  `<span class="status ${style}">${esc(name)}</span>`;
const pages = {
  overview: ["Portfolio", "Open", "Closed"],
  execution: ["Execution", "Trades", "Exits"],
  sources: ["Sources", "Traders", "Groups", "Wallets"],
  activity: ["Activity", "Events", "Messages"],
};
let page,
  tab,
  data,
  days = 7,
  paused = false,
  busy = false,
  lastUpdate,
  visible = [],
  recent = [];
function setTheme(value) {
  document.documentElement.dataset.theme = value;
  $("theme").innerHTML = icon(value === "dark" ? "sun" : "theme");
}
setTheme(localStorage.getItem("theme") || "dark");
$("theme").onclick = () => {
  setTheme(
    document.documentElement.dataset.theme === "dark" ? "light" : "dark",
  );
  localStorage.setItem("theme", document.documentElement.dataset.theme);
};
for (const name of ["pause", "refresh", "close"])
  $(name).innerHTML = icon(name);
$("find").insertAdjacentHTML("afterbegin", icon("search"));
$("close").onclick = () => document.querySelector("dialog").close();
$("pause").onclick = () => {
  paused = !paused;
  $("pause").innerHTML = icon(paused ? "play" : "pause");
  $("pause").ariaLabel = paused ? "Resume updates" : "Pause updates";
  if (!paused) load();
  health();
};
$("refresh").onclick = () => load();
function health() {
  const stale =
    !$("alert").hidden || !lastUpdate || Date.now() - lastUpdate > 15000;
  const message = paused
    ? "Updates paused"
    : stale
      ? "Data unavailable"
      : data.bot.online
        ? "Worker online"
        : "Worker offline";
  $("health").textContent = message;
  $("health").className =
    paused || stale ? "warn" : data.bot.online ? "good" : "muted";
  $("stamp").textContent = lastUpdate ? time(lastUpdate) : "";
}
function navigate() {
  page = Object.hasOwn(pages, location.hash.slice(1))
    ? location.hash.slice(1)
    : "overview";
  const [title, ...names] = pages[page];
  document.title = title + " | Trader Lite";
  document.querySelector("h1").textContent = title;
  for (const link of document.querySelectorAll("nav a")) {
    if (link.hash === "#" + page) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  $("overview").hidden = $("recent").hidden = page !== "overview";
  $("desk").classList.toggle("wide", page !== "overview");
  $("tabs").innerHTML = names.map((n) => `<button>${n}</button>`).join("");
  choose(names[0]);
  window.scrollTo(0, 0);
}
function choose(name) {
  tab = name;
  for (const b of $("tabs").children)
    b.setAttribute("aria-pressed", String(b.textContent === tab));
  $("query").value = $("chain").value = "";
  $("chain").hidden = !["Open", "Closed", "Trades", "Wallets"].includes(tab);
  $("query").placeholder =
    "Search " + (page === "overview" ? "positions" : tab.toLowerCase());
  $("records").scrollTop = 0;
  if (data) render();
}
window.onhashchange = navigate;
$("tabs").onclick = (e) => {
  if (e.target.matches("button")) choose(e.target.textContent);
};
$("query").oninput = $("chain").onchange = () => {
  if (data) records();
};
$("profile").onchange = rules;
$("range").onclick = (e) => {
  if (!e.target.matches("button")) return;
  days = parseInt(e.target.textContent, 10);
  for (const b of $("range").children)
    b.setAttribute("aria-pressed", String(b === e.target));
  if (data) chart();
};

function terrain() {
  let paths = "";
  for (let j = 0; j < 36; j++) {
    const points = [];
    for (let i = 0; i <= 160; i++) {
      const x = i * 5;
      const ridge = (cx, width) => Math.exp(-(((x - cx) / width) ** 2));
      const y =
        138 +
        j * 1.75 -
        31 * ridge(165 + j * 3, 132) -
        73 * ridge(450 + j * 6, 130) -
        120 * ridge(695 - j * 2, 90) +
        10 * Math.sin(i / 14 + j / 7);
      points.push(x + "," + y.toFixed(1));
    }
    paths += `<polyline points="${points.join(" ")}" opacity="${0.65 - j * 0.014}"/>`;
  }
  return `<svg class="terrain" viewBox="0 0 800 180" preserveAspectRatio="none" fill="none" stroke="currentColor" stroke-width=".8" aria-hidden="true">${paths}</svg>`;
}
const landscape = terrain();
function chart() {
  const utc = Math.floor(Date.now() / 86400000);
  const history = new Map(data.history.map((h) => [h.day, h.usd]));
  let total = 0,
    found = false;
  const series = Array.from({ length: days }, (_, i) => {
    const t = (utc - days + 1 + i) * 86400000,
      key = new Date(t).toISOString().slice(0, 10);
    if (history.has(key)) {
      total += history.get(key);
      found = true;
    }
    return { t, total };
  });
  if (
    $("chart").dataset.series === JSON.stringify(series) &&
    $("chart").dataset.found === String(found)
  )
    return;
  $("chart").dataset.series = JSON.stringify(series);
  $("chart").dataset.found = String(found);
  const description = found
    ? `Cumulative over ${days} days, UTC · Realized USD estimate`
    : `No priced exits in the last ${days} days`;
  const figure = `<div class="figure"><div class="big ${tone(total)}">${found ? money(total) : "&mdash;"}</div><p id="hint">${description}</p></div>`;
  if (!found) {
    if ($("hint")?.textContent !== description)
      $("chart").innerHTML = figure + landscape;
    return;
  }
  const values = series.map((s) => s.total),
    min = Math.min(0, ...values),
    max = Math.max(0, ...values);
  const y = (v) => (max === min ? 66 : 122 - ((v - min) / (max - min)) * 110);
  const x = (i) => ((i + 0.5) * 700) / days;
  const path =
    `M0,${y(0)}` +
    series.map((s, i) => `H${x(i)}V${y(s.total)}`).join("") +
    "H700";
  const color = total < 0 ? "var(--bad)" : "var(--accent)";
  $("chart").innerHTML =
    figure +
    `<div class="plot"><svg viewBox="0 0 700 134" preserveAspectRatio="none" role="img" aria-label="${description}">
    <defs><linearGradient id="shade" x2="0" y2="1"><stop stop-color="${color}" stop-opacity=".23"/><stop offset="1" stop-color="${color}" stop-opacity=".01"/></linearGradient></defs>
    <path d="M0 ${y(0)}H700" stroke="var(--muted)" stroke-opacity=".5" stroke-dasharray="3 5"/>
    <path d="${path}V134H0Z" fill="url(#shade)"/><path d="${path}" stroke="${color}" stroke-width="2" fill="none" vector-effect="non-scaling-stroke"/>
    <path id="cursor" stroke="var(--muted)" stroke-dasharray="2 3"/></svg>
    <div class="axis">${[0, 0.25, 0.5, 0.75, 1].map((r) => `<span>${date(series[Math.round((days - 1) * r)].t)}</span>`).join("")}</div></div>`;
  const plot = document.querySelector(".plot svg");
  plot.onpointermove = (e) => {
    const box = plot.getBoundingClientRect();
    const i = Math.max(
      0,
      Math.min(
        days - 1,
        Math.floor((days * (e.clientX - box.left)) / box.width),
      ),
    );
    $("cursor").setAttribute("d", `M${x(i)} 0v134`);
    $("hint").textContent =
      `${date(series[i].t)} UTC  /  ${money(series[i].total)}`;
  };
  plot.onpointerleave = () => {
    $("hint").textContent = description;
    $("cursor").removeAttribute("d");
  };
}

function rules() {
  const s =
    data.approvedAccounts[$("profile").value]?.strategy || data.strategy;
  const row = (title, detail, value, color) =>
    `<div class="rule ${color}"><span>${title}<p class="sub">${esc(detail)}</p></span><b>${esc(value)}</b></div>`;
  const native = data.bot.nativeRequested;
  $("rules").innerHTML =
    `<div class="ladder">` +
    row(
      "First target",
      `Sell ${s.take_profit_sell_pct}% of holdings`,
      s.first_take_profit_multiple + "x",
      "good",
    ) +
    row(
      "Second target",
      s.second_take_profit_multiple
        ? `Sell ${s.second_take_profit_sell_pct ?? s.take_profit_sell_pct}% of remainder`
        : "No second sale",
      s.second_take_profit_multiple
        ? s.second_take_profit_multiple + "x"
        : "Off",
      "good",
    ) +
    row(
      "Trailing stop",
      "Drawdown after first target",
      s.trailing_stop_enabled ? s.trailing_drawdown_pct + "%" : "Off",
      "accent",
    ) +
    row("Stop loss", "Close remaining position", s.stop_loss_pct + "%", "bad") +
    `</div><p class="note">${native ? "GMGN exits requested for new positions." : !data.bot.marketData ? "Offline simulation. Market exits are paused." : s.momentum_take_profit_enabled ? `Momentum exit at ${s.momentum_min_multiple}x or above on a ${s.momentum_negative_change_5m_pct}% move in 5 min.` : "Worker exits. Momentum rule off."}</p>`;
}

function eventInfo(e) {
  const p = JSON.parse(e.payload_json);
  const name =
    p.sender?.username || p.sender?.displayName || p.trader?.username;
  const contract = p.token?.contract || p.tokens?.[0]?.contract;
  const summary = [name, short(contract), p.reason]
    .filter((v) => v && v !== "-")
    .join(" / ");
  const description =
    p.textPreview ||
    summary ||
    p.error ||
    (p.positionId ? "Position #" + p.positionId : "Worker");
  const warning = /failed|uncertain|missing/.test(e.type);
  const symbol = warning
    ? "error"
    : e.type.includes("exit")
      ? "up"
      : e.type === "trade_executed"
        ? "down"
        : "message";
  return {
    description,
    symbol,
    theme: warning ? "bad" : symbol === "message" ? "accent" : "good",
    title: label(e.type),
  };
}
function activity() {
  recent = data.events.slice(0, 5);
  const html = recent
    .map((e, i) => {
      const a = eventInfo(e);
      return `<button class="row" data-index="${i}"><span class="${a.theme}">${icon(a.symbol)}</span><span>${esc(a.title)}<span class="sub clip">${esc(a.description)}</span></span><time>${time(e.created_at)}</time></button>`;
    })
    .join("");
  updateRows(
    "feed",
    html ||
      empty(
        "pulse",
        "No activity yet",
        "Messages and order updates appear here.",
      ),
    recent,
  );
}
function updateRows(id, html, rows) {
  const root = $(id);
  const focused = root.contains(document.activeElement)
    ? document.activeElement.closest("[data-index]")?.dataset.index
    : undefined;
  if (root._lastMarkup !== html) {
    root.innerHTML = html;
    root._lastMarkup = html;
    if (focused !== undefined) {
      const row = root.querySelector('[data-index="' + focused + '"]');
      (row?.querySelector("button") ?? row)?.focus({ preventScroll: true });
    }
  }
  root.onclick = (e) => {
    const target = e.target.closest("[data-index]");
    if (target) showDetails(rows[Number(target.dataset.index)]);
  };
}
function showDetails(row) {
  const fields = row.payload_json
    ? {
        event: label(row.type),
        created_at: row.created_at,
        ...JSON.parse(row.payload_json),
      }
    : row;
  const renderValue = (k, v) => {
    if (/(_at|At)$/.test(k) && typeof v === "number") return stamp(v);
    if (typeof v === "boolean") return v ? "Yes" : "No";
    return String(v);
  };
  const entries = Object.entries(fields).filter(
    ([, v]) => v != null && v !== "",
  );
  $("details").innerHTML =
    "<dl>" +
    entries
      .filter(([, v]) => typeof v !== "object")
      .map(
        ([k, v]) =>
          `<dt>${esc(label(k))}</dt><dd>${esc(renderValue(k, v))}</dd>`,
      )
      .join("") +
    "</dl>" +
    entries
      .filter(([, v]) => typeof v === "object")
      .map(
        ([k, v]) =>
          `<details><summary>${esc(label(k))}</summary><pre>${esc(JSON.stringify(v, null, 2))}</pre></details>`,
      )
      .join("") +
    (row.contract ? '<button id="copy">Copy contract</button>' : "");
  if ($("copy"))
    $("copy").onclick = async () => {
      try {
        await navigator.clipboard.writeText(row.contract);
        $("copy").textContent = "Copied";
      } catch {
        $("copy").textContent = "Select the contract above to copy";
      }
    };
  document.querySelector("dialog").showModal();
}
const chainNames = {
  solana: "Solana",
  ethereum: "Ethereum",
  base: "Base",
  bsc: "BSC",
};
function token(p) {
  const shape = {
    solana:
      '<path fill="#96eada" d="M7 6h13l-3 3H4zm-3 5h13l3 3H7zm3 5h13l-3 3H4z"/>',
    ethereum:
      '<path fill="#b5bcff" d="M12 2 5 13l7 4 7-4zM5 15l7 7 7-7-7 4z"/>',
    base: '<path fill="#829fff" d="M4 11a8 8 0 1 1 0 2h9v-2z"/>',
    bsc: '<path fill="#efbe78" d="m12 3 9 9-9 9-9-9zM7 12l5 5 5-5-5-5z" fill-rule="evenodd"/>',
  };
  return `<span class="pair"><svg class="coin" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="12" fill="#252836"/>${shape[p.chain] || ""}</svg><span class="mono">${pair(short(p.contract), chainNames[p.chain])}</span></span>`;
}
function records() {
  const closed = tab === "Closed";
  const enabled = (p) =>
    status(p.enabled ? "Enabled" : "Disabled", p.enabled ? "good" : "muted");
  const text = (v) => `<span class="clip">${esc(v ?? "-")}</span>`;
  const views = {
    Open: [
      closed ? data.closed : data.open,
      [
        "Contract",
        "Trader",
        "Entry",
        closed ? "Exit / last" : "Latest",
        closed ? "Realized" : "Open P&L",
        "Remaining",
      ],
      (p) => {
        const value = closed ? p.realizedPnlPct : p.pnlPct;
        return [
          token(p),
          text(trader(p)),
          money(p.entryPriceUsd),
          money(p.currentPriceUsd),
          p.walletReview || p.receiptPending ? status("P&L pending", "warn")
            : closed && p.realizedPnlSol != null
              ? pair(p.realizedPnlSol.toFixed(7) + " SOL · " + pct(100*p.realizedPnlSol/p.investmentSol), "≈ " + money(p.realizedPnlUsd))
              : `<span class="${tone(value)}">${pair(pct(value), p.investmentUsd ? money(closed ? p.realizedPnlUsd : p.pnlUsd) : "N/A")}</span>`,
          p.walletReview ? status(p.walletReview, "warn")
            : p.lastExitReason === "manual_close" ? status("Closed manually", "good")
            : p.lastExitReason === "external_sell" ? pair("Manual sale · " + pct(p.remainingPct).replace("+", "") + " left", money(p.realizedPnlUsd) + " realized")
            : p.exitPending
            ? status("Review", "warn")
            : pct(p.remainingPct).replace("+", ""),
        ];
      },
    ],
    Trades: [
      data.trades,
      ["Contract", "Time", "Trader", "Amount", "Status", "Reason"],
      (p) => [
        token(p),
        stamp(p.created_at),
        text(trader(p)),
        text(p.amount),
        status(
          p.wallet_review || (p.last_exit === "manual_close" ? "Closed manually" : p.last_exit === "external_sell" ? "Partial manual sale" : p.position_status === "closed" ? "Closed" : label(p.status)),
          p.status === "bought"
            ? "good"
            : p.status === "failed"
              ? "bad"
              : "warn",
        ),
        text(p.error),
      ],
    ],
    Exits: [
      data.exits,
      ["Position", "Time", "Reason", "% of original", "Est. P&L", "Status"],
      (p) => [
        "#" + Number(p.position_id),
        stamp(p.created_at),
        text(p.reason === "manual_close" ? "Closed manually" : p.reason === "external_sell" ? "Partial manual sale" : label(p.reason)),
        p.sell_pct.toFixed(2) + "%",
        p.realized_sol != null ? pair(p.realized_sol.toFixed(7) + " SOL", "≈ " + money(p.realized_usd)) : p.realized_usd == null ? "Pending" : money(p.realized_usd),
        p.error ? status("Review", "warn") : status("Recorded", "good"),
      ],
    ],
    Traders: [
      data.approvedAccounts,
      [
        "Trader",
        "Buy size",
        "Slippage",
        "Priority fee",
        "First target",
        "Stop",
        "Status",
      ],
      (p) => [
        text(profileName(p)),
        text(p.amount),
        p.slippageBps / 100 + "%",
        text(p.priorityFee),
        p.strategy.first_take_profit_multiple + "x",
        p.strategy.stop_loss_pct + "%",
        enabled(p),
      ],
    ],
    Groups: [
      data.groups,
      ["Group", "Chat ID", "Status"],
      (p) => [text(p.title), text(p.id), enabled(p)],
    ],
    Wallets: [
      Object.entries(data.bot.chainWallets).map(([chain, address]) => ({
        chain,
        address,
      })),
      ["Chain", "Address"],
      (p) => [text(chainNames[p.chain]), text(p.address)],
    ],
    Events: [
      data.events,
      ["Event", "Time", "Details"],
      (p) => [
        text(eventInfo(p).title),
        stamp(p.created_at),
        text(eventInfo(p).description),
      ],
    ],
    Messages: [
      data.messages,
      ["Sender", "Time", "Preview", "Tokens"],
      (p) => {
        const m = JSON.parse(p.payload_json);
        return [
          text(
            m.sender?.username || m.sender?.displayName || m.sender?.telegramId,
          ),
          stamp(p.created_at),
          text(m.textPreview),
          text(m.tokenCount),
        ];
      },
    ],
  };
  const [rows, headers, cells] = views[closed ? "Open" : tab];
  const query = $("query").value.trim().toLowerCase();
  visible = rows.filter(
    (r) =>
      (!$("chain").value || r.chain === $("chain").value) &&
      (!query || JSON.stringify(r).toLowerCase().includes(query)),
  );
  let html;
  if (visible.length) {
    const head = headers.map((h) => `<th scope="col">${h}</th>`).join("");
    const body = visible
      .map(
        (r, i) =>
          `<tr class="row" data-index="${i}">${cells(r)
            .map(
              (v, j) =>
                `<td data-label="${headers[j]}">${j ? v : `<button>${v}</button>`}</td>`,
            )
            .join("")}<td>${icon("arrow")}</td></tr>`,
      )
      .join("");
    html = `<table><thead><tr>${head}<th aria-label="Details"></th></tr></thead><tbody>${body}</tbody></table>`;
  } else if (query || $("chain").value)
    html = empty(
      "search",
      "No matches",
      "Try another search or clear the filters.",
    );
  else if (page === "overview")
    html = empty(
      "stack",
      "No " + tab.toLowerCase() + " positions",
      closed
        ? "Completed positions will appear here."
        : data.bot.approvedAccounts && data.bot.telegramGroups
          ? "Positions appear here after a confirmed buy."
          : "Configure a trader and group to monitor new positions.",
    );
  else
    html = empty(
      "stack",
      "No " + tab.toLowerCase() + " yet",
      "There are no records in this view.",
    );
  updateRows("records", html, visible);
}
function render() {
  $("mode").textContent =
    data.bot.mode === "dry-run" ? "Dry run" : "Live trading";
  $("mode").dataset.mode = data.bot.mode;
  $("summary").textContent =
    `${data.bot.approvedAccounts} traders / ${data.bot.telegramGroups} groups`;
  if (page === "overview") {
    const profiles =
      '<option value="">Default</option>' +
      data.approvedAccounts
        .map((a, i) => `<option value="${i}">${esc(profileName(a))}</option>`)
        .join("");
    if ($("profile").innerHTML !== profiles) {
      const previous = $("profile").value;
      $("profile").innerHTML = profiles;
      $("profile").value = previous === "Default" ? "" : previous;
    }
    const metric = (name, value, limit, style = "") =>
      `<div class="metric"><div class="sub">${name}</div><strong class="${style}">${esc(value)}${limit ? `<small>/ ${limit}</small>` : ""}</strong></div>`;
    const priced = data.open.filter(p => !p.walletReview && !p.receiptPending);
    const open = priced.reduce((sum, p) => sum + (p.pnlUsd || 0), 0);
    const known = priced.every((p) => p.investmentUsd != null) && (priced.length || !data.open.length);
    $("metrics").innerHTML =
      metric(
        priced.length === data.open.length ? "Open P&L" : "Open P&L · pending excluded",
        known ? money(open) : "N/A",
        null,
        known ? tone(open) : "",
      ) +
      metric("Open positions", data.openPositions, data.bot.maxOpen) +
      metric("Buys today", data.todayTrades, data.bot.maxDaily);
    const deposits = data.deposits;
    $("deposits").hidden = !deposits?.funded;
    if (deposits?.funded) {
      const sol = n => (n / 1e9).toFixed(9) + " SOL";
      $("depositTotals").textContent = [
        "Funded " + sol(deposits.funded),
        "Returned " + sol(deposits.returned),
        "Outstanding " + sol(deposits.funded - deposits.returned),
        "Net cleanup refunds " + sol(deposits.net),
        "Cleanup costs " + sol(deposits.cleanupCost)
      ].join(" · ");
    }
    rules();
    chart();
    activity();
  }
  records();
}
async function load() {
  if (busy) return;
  busy = true;
  try {
    const response = await fetch("/api/monitor", {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error("Monitor unavailable");
    data = await response.json();
    render();
    lastUpdate = Date.now();
    $("alert").hidden = true;
  } catch {
    $("alert").hidden = false;
    $("alert").textContent =
      "Refresh failed. " +
      (lastUpdate
        ? "Showing data from " + time(lastUpdate) + "."
        : "Check your connection and dashboard access.");
  } finally {
    health();
    busy = false;
  }
}
navigate();
load();
setInterval(() => {
  if (!paused && !document.hidden) load();
}, 5000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !paused) load();
});
