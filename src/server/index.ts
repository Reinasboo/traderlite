import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { loadConfig, profileForAccount } from "../config.js";
import { requireDashboardAuth } from "./auth.js";
import { TraderDatabase } from "../store/database.js";

const config = loadConfig();
const db = new TraderDatabase(config.database.path);
const port = Number(process.env.PORT ?? 3000);

const assets = new Map([
  ["/", ["text/html", "index.html"]],
  ["/favicon.svg", ["image/svg+xml", "favicon.svg"]],
  ["/social-preview.svg", ["image/svg+xml", "social-preview.svg"]],
  ["/social-preview.png", ["image/png", "social-preview.png"]],
  ["/dashboard.css", ["text/css", "dashboard.css"]],
  ["/dashboard.js", ["text/javascript", "dashboard.js"]]
].map(([path, [type, file]]) => [path, { type, content: readFileSync(new URL("./dashboard/" + file, import.meta.url)) }]));

const server = createServer((request, response) => {
  if (request.method !== "GET") {
    response.writeHead(405, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "monitoring server is read-only" }));
    return;
  }

  const path = request.url?.split("?")[0] ?? "/";
  const publicAsset = ['/favicon.svg', '/social-preview.svg', '/social-preview.png'].includes(path);
  const socialPreview = path === "/" && isSocialPreviewCrawler(request.headers["user-agent"]);
  if (!publicAsset && !socialPreview && !requireDashboardAuth(config, request, response)) {
    return;
  }

  response.setHeader("cache-control", "no-store");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=()");
  response.setHeader("content-security-policy", "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  if (path === "/api/monitor") {
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(monitorPayload()));
    return;
  }

  const asset = assets.get(path);
  if (!asset) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": asset.type + "; charset=utf-8" });
  response.end(asset.content);
});

function isSocialPreviewCrawler(userAgent: string | undefined): boolean {
  return /whatsapp|facebookexternalhit|twitterbot|linkedinbot|slackbot|telegrambot|discordbot/i.test(userAgent ?? "");
}

const host = process.env.DASHBOARD_HOST ?? (config.dashboard.auth_enabled ? "0.0.0.0" : "127.0.0.1");
server.listen(port, host, () => {
  const address = server.address();
  console.log(`Read-only monitoring dashboard listening on http://${host}:${typeof address === "object" && address ? address.port : port}`);
});

function monitorPayload() {
  const activeGroupIds = config.telegram.groups.filter((group) => group.enabled).map((group) => group.id);
  return {
    bot: {
      online: db.workerOnline(),
      marketData: !config.gmgn.dry_run || config.gmgn.dry_run_market_data,
      nativeRequested: !config.gmgn.dry_run && config.gmgn.attach_exit_orders,
      maxOpen: config.risk.max_open_positions,
      maxDaily: config.risk.max_daily_trades,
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
    history: db.realizedHistory(),
    deposits: db.accountSummary(),
    ...snapshotForDashboard(activeGroupIds)
  };
}

function snapshotForDashboard(ids: Array<string | number>) {
  const snapshot = db.monitoringSnapshot(ids);
  for (const position of [...snapshot.open, ...snapshot.closed]) {
    delete position.wallet;
    if (config.jupiter.enabled && !config.gmgn.dry_run && position.chain === "solana" && !position.nativeExits && position.investmentSol == null) position.receiptPending = true;
    if (position.walletReview || position.receiptPending) delete position.pnlUsd;
  }
  return snapshot;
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
