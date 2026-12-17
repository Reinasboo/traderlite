# Trader Lite

Telegram Alpha Copy Trader is a low-latency TypeScript bot that monitors approved Telegram accounts in selected groups, detects token contracts or supported token links, and routes buys/sells through GMGN CLI.

The dashboard is read-only. It monitors bot status, approved traders, monitored groups, open positions, closed positions, exits, PnL, trades, and logs. It cannot trigger trades or change settings.

## Features

- Telegram MTProto listener using a normal Telegram user session
- Private group support through numeric Telegram chat IDs
- Approved account whitelist by username, Telegram ID, or display name
- Solana/EVM contract and link detection
- GMGN swap execution adapter
- Database-level duplicate protection per `(chain, contract)`
- SQLite position, trade, exit, event, and price snapshot storage
- Read-only terminal-style dashboard
- Configurable 5x/7x take profit, -60% stop loss, post-5x trailing stop, and momentum take-profit guard
- Railway-friendly start command

## Safety Defaults

The default config uses:

- `GMGN_DRY_RUN=true`
- `0.05 SOL` buy size
- `500` slippage bps
- `0.001 SOL` Solana priority fee
- duplicate protection enabled
- read-only dashboard

Do not disable dry-run until Telegram monitoring, token detection, GMGN market reads, wallet config, and a controlled test trade are verified.

## Install

Use Node.js 22.13 or newer. The database uses the built-in `node:sqlite` module. Development commands compile TypeScript before starting.

```bash
npm install
npx skills add GMGNAI/gmgn-skills
copy config.example.yaml config.yaml
copy .env.example .env
```

On macOS/Linux:

```bash
cp config.example.yaml config.yaml
cp .env.example .env
```

## Environment

Fill `.env`:

```env
CONFIG_PATH=config.yaml
DATABASE_PATH=./trader-lite.sqlite

DASHBOARD_AUTH_ENABLED=false
DASHBOARD_USERNAME=admin
DASHBOARD_PASSWORD=

TELEGRAM_API_ID=
TELEGRAM_API_HASH=
TELEGRAM_SESSION=

GMGN_CLI_PATH=gmgn-cli
GMGN_DRY_RUN=true
GMGN_DRY_RUN_MARKET_DATA=false
GMGN_WALLET_ADDRESS=
GMGN_SOLANA_WALLET_ADDRESS=
GMGN_ETHEREUM_WALLET_ADDRESS=
GMGN_BASE_WALLET_ADDRESS=
GMGN_BSC_WALLET_ADDRESS=
GMGN_API_KEY=
GMGN_PRIVATE_KEY=
GMGN_ALLOW_AUTOMATED_TRADES=
GMGN_EXECUTION_MODE=cli
GMGN_API_HOST=https://openapi.gmgn.ai
GMGN_ORDER_POLL_ATTEMPTS=3
GMGN_ORDER_POLL_INTERVAL_MS=5000
GMGN_ATTACH_EXIT_ORDERS=true

NOTIFY_TELEGRAM_ENABLED=false
NOTIFY_TELEGRAM_CHAT_ID=
```

Create Telegram API credentials at:

```text
https://my.telegram.org/apps
```

## Telegram Session

This bot connects as your normal Telegram user through MTProto, not as a Telegram Bot API bot.

For the first run, leave `TELEGRAM_SESSION=` empty and run:

```bash
npm run bot:dev
```

Enter the phone number, Telegram login code, and 2FA password if prompted. The bot prints:

```text
Telegram session: ...
```

Paste that full string into `.env` as `TELEGRAM_SESSION`. Future runs can reconnect without interactive login.

## Private Groups

Private groups need a numeric chat ID for strict filtering.

List dialogs:

```bash
npm run telegram:dialogs
```

Find your group and put its numeric `id` in `config.yaml`:

```yaml
telegram:
  groups:
    - id: -1001234567890
      title: "Private Alpha Group"
      enabled: true
```

## Whitelist Traders

An empty enabled group list accepts no messages. Numeric Telegram IDs take precedence over usernames, which take precedence over display names. For live trading, pin the numeric user and group IDs. Display names alone are ambiguous.

Only approved accounts trigger buys:

```yaml
approved_accounts:
  - username: "TraderOne"
    enabled: true
    profile:
      amount: "0.05 SOL"
      slippage_bps: 500
      priority_fee: "0.001 SOL"
      delay_ms: 0
  - username: "TraderTwo"
    enabled: true
    profile: {}
  - username: "GroupScopedTrader"
    groups:
      - -1001234567890
    enabled: true
    profile: {}
```

`profile: {}` inherits the defaults under `trade`.
When `groups` is set on an account, that account can only trigger buys inside those Telegram chat IDs.

## Run Locally

Start dashboard only:

```bash
npm run dashboard:dev
```

Start bot only:

```bash
npm run bot:dev
```

Build and run both dashboard and bot:

```bash
npm run build
npm start
```

Dashboard defaults to:

```text
http://localhost:3000
```

### Monitor views

The Overview shows cumulative estimated realized P&L for 7, 30 or 90 UTC days. Only exits recorded with a known token quantity after the chart migration contribute. Historical rows without per-exit USD amounts remain in the ledger. The decorative line pattern indicates an empty chart.

Execution lists recent trades and exits. Sources shows configured accounts, groups and masked wallet addresses. Activity separates worker events from Telegram messages. Search and filters apply to the loaded records. Select a row for details. Pausing refresh leaves the trading worker running.

Run `npm run test:dashboard` with Playwright Chromium installed to check the dashboard against isolated data.

## Exit Strategy

Default strategy:

- Stop loss: sell 100% at -60% from entry.
- First take profit: sell 50% at 5x from entry.
- After 5x take profit: enable trailing stop.
- Trailing stop: close remaining position after a 50% drawdown from the post-5x peak.
- Second take profit: sell 50% of remaining at 7x from entry.
- Momentum take profit: after 5x only, sell 50% when 5-minute momentum turns negative beyond the configured threshold. It never fires below 5x.

The worker actively checks every open position on `trade.exit_monitor_interval_ms` milliseconds. Each pass reads wallet token balance, GMGN token info, and GMGN 1-minute kline data, stores the latest price/market-cap/liquidity/volume snapshot, then evaluates the exit rules above.

When `GMGN_ATTACH_EXIT_ORDERS=true`, new live buys also include GMGN native condition orders:

- `profit_stop` at 5x for 50% of current holdings.
- `profit_stop` at 7x for 50% of current holdings.
- `loss_stop` at -60% for 100% of current holdings.
- `profit_stop_trace` activated at 5x with a 50% drawdown callback for 100% of remaining holdings.

Each new position stores its wallet and exit manager. When GMGN returns a `strategy_order_id`, GMGN alone executes exits. If native orders were requested but the confirmed receipt lacks a strategy ID, the worker manages exits and logs a warning. Verify this case against your GMGN account. The monitor tracks balances and estimates external sales from observed changes when the original quantity is known. This includes sales made outside the bot. Use `GMGN_ATTACH_EXIT_ORDERS=false` for worker-managed exits including the one-time momentum rule. Changing this setting affects new positions. Older positions without an ownership field use the current setting, so verify their existing orders before restarting.

Exit percentages apply to current holdings. The ledger stores the fraction of the original quantity sold. Two consecutive 50% exits leave 25%. PnL uses fill prices where available and market estimates otherwise. Fees are excluded. Dashboard aggregate percentages use the known cost basis.

### Simulation

Offline dry runs use a placeholder entry price of $1 and skip market checks for exits. Set `GMGN_DRY_RUN_MARKET_DATA=true` with a GMGN API key for market-driven paper exits. This mode reads prices through the API and simulates swaps without wallet queries. The database path gets a `.dry-run.sqlite` or `.paper.sqlite` suffix so simulations cannot create live positions. Check older shared databases for simulated positions before enabling live execution.

## Risk Rules

Successful purchases stay blocked permanently per chain and contract. A new post can retry a definitive failure or rejected reservation after `duplicate_window_seconds`. Unresolved submissions remain blocked. A pending exit lock prevents overlapping or repeated sells. For an uncertain order, reconcile the order and wallet with GMGN before clearing the reservation or exit lock. A confirmed buy without an entry price is flagged for review and still consumes capacity.

Amounts and maximum position sizes require an explicit native currency (SOL on Solana, ETH on Ethereum or Base, BNB on BSC). Incompatible units are rejected. The worker enforces `max_daily_trades` using confirmed buys since local midnight and pending entries. It checks `max_open_positions` in the same database transaction as the reservation. Optional liquidity, market cap and developer checks reject missing data. They require market reads even in simulation.

## Live Trading

Live unattended execution requires a matching wallet, credentials and explicit automation permission. Example settings follow.

```env
GMGN_DRY_RUN=false
GMGN_WALLET_ADDRESS=your-wallet
GMGN_SOLANA_WALLET_ADDRESS=your-solana-wallet
GMGN_ETHEREUM_WALLET_ADDRESS=your-ethereum-wallet
GMGN_BASE_WALLET_ADDRESS=your-base-wallet
GMGN_BSC_WALLET_ADDRESS=your-bsc-wallet
GMGN_API_KEY=your-gmgn-api-key
GMGN_PRIVATE_KEY=your-gmgn-cli-generated-private-key
GMGN_ALLOW_AUTOMATED_TRADES=1
```

Generate the GMGN API key and signing private key with:

```bash
gmgn-cli config
```

`GMGN_PRIVATE_KEY` is the GMGN CLI generated signing key. It is not your Phantom, Solflare, Backpack, or hardware wallet private key. The GMGN API key must be bound to the wallet address used for the trade chain. `GMGN_WALLET_ADDRESS` is still accepted as a fallback, but use `GMGN_SOLANA_WALLET_ADDRESS`, `GMGN_ETHEREUM_WALLET_ADDRESS`, `GMGN_BASE_WALLET_ADDRESS`, and `GMGN_BSC_WALLET_ADDRESS` when trading multiple chains.

The executor is wired for:

- `gmgn-cli swap`
- `gmgn-cli swap --condition-orders` for native GMGN TP/SL/trailing protection
- `gmgn-cli order get` polling until confirmed, failed, expired, or timed out
- `gmgn-cli portfolio token-balance` post-trade verification
- `gmgn-cli token info`
- `gmgn-cli market kline`

`GMGN_EXECUTION_MODE=cli` is the default and recommended production mode. `GMGN_EXECUTION_MODE=api` uses the OpenAPI client bundled with `gmgn-cli`; keep it opt-in until you have tested it against your own GMGN account and IP whitelist.

## Alerts and Dashboard Auth

Telegram alerts use the same MTProto user session as the listener. Set:

```env
NOTIFY_TELEGRAM_ENABLED=true
NOTIFY_TELEGRAM_CHAT_ID=<chat-or-user-id>
```

Alerts are sent for startup, trade submission, confirmed buys, failed buys, exit submission, confirmed exits, and failed exits.

The dashboard binds to loopback by default when authentication is off. With authentication on, it listens on all interfaces. For Railway, enable authentication and use HTTPS. Override the bind address with `DASHBOARD_HOST` if needed. The connection indicator requires a Telegram-connected worker heartbeat within 30 seconds.

```env
DASHBOARD_AUTH_ENABLED=true
DASHBOARD_USERNAME=admin
DASHBOARD_PASSWORD=<strong-password>
```

Keep private keys and Telegram sessions out of git.

## Checks

```bash
npm audit
npm test
npm run typecheck
npm run build
```

## Railway

The repository includes `railway.toml`.

Set Railway environment variables from `.env`, especially:

- `CONFIG_YAML` with the contents of your private YAML config, or `CONFIG_PATH=config.yaml` if you provide a mounted/generated config file
- `DATABASE_PATH` set to a persistent volume path such as `/data/trader-lite.sqlite`
- `TELEGRAM_API_ID`
- `TELEGRAM_API_HASH`
- `TELEGRAM_SESSION`
- `GMGN_CLI_PATH`
- `GMGN_DRY_RUN`
- `GMGN_WALLET_ADDRESS`
- `GMGN_SOLANA_WALLET_ADDRESS`
- `GMGN_ETHEREUM_WALLET_ADDRESS`
- `GMGN_BASE_WALLET_ADDRESS`
- `GMGN_BSC_WALLET_ADDRESS`
- `GMGN_API_KEY`
- `GMGN_PRIVATE_KEY`
- `GMGN_ALLOW_AUTOMATED_TRADES`
- `GMGN_EXECUTION_MODE`
- `GMGN_ORDER_POLL_ATTEMPTS`
- `GMGN_ORDER_POLL_INTERVAL_MS`
- `GMGN_ATTACH_EXIT_ORDERS`
- `DASHBOARD_AUTH_ENABLED`
- `DASHBOARD_USERNAME`
- `DASHBOARD_PASSWORD`
- `NOTIFY_TELEGRAM_ENABLED`
- `NOTIFY_TELEGRAM_CHAT_ID`

Railway runs:

```bash
npm start
```

which starts both the read-only dashboard and the Telegram worker.

For production duplicate protection and trade history, attach a Railway volume and mount it at `/data`.
