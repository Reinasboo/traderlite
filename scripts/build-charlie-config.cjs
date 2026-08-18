const YAML = require("yaml");

const vars = JSON.parse(process.env.RAILWAY_VARS_JSON || "{}");
if (!vars.CONFIG_YAML) {
  throw new Error("CONFIG_YAML is missing");
}

const config = YAML.parse(vars.CONFIG_YAML);
const groupId = -1001928073501;
const commonExitStrategy = {
  second_take_profit_multiple: null,
  take_profit_sell_pct: 70,
  trailing_stop_enabled: false,
  momentum_take_profit_enabled: false
};

const accounts = [
  { username: "immortalrypto", telegram_id: "280368022", tp: 5, sl: -40 },
  { username: "bnumarrr", telegram_id: "1988407637", tp: 5, sl: -40 },
  { username: "oghenesuvw", telegram_id: "919845113", tp: 10, sl: -50 },
  { username: "Charlesponzu", telegram_id: "578257989", tp: 20, sl: -50 },
  { username: "cryptog142", telegram_id: "1769384321", tp: 5, sl: -50 }
];

config.telegram = config.telegram || {};
config.telegram.groups = [{ id: groupId, title: "Charlie Degens Chat", enabled: true }];
config.trade = config.trade || {};
config.trade.default_slippage_bps = 1000;
config.trade.default_priority_fee = "0.001 SOL";
config.approved_accounts = accounts.map((account) => ({
  username: account.username,
  telegram_id: account.telegram_id,
  groups: [groupId],
  enabled: true,
  profile: {
    slippage_bps: 1000,
    priority_fee: config.trade.default_priority_fee,
    exit_strategy: {
      ...commonExitStrategy,
      stop_loss_pct: account.sl,
      first_take_profit_multiple: account.tp
    }
  }
}));

const output = YAML.stringify(config);
const check = YAML.parse(output);
if (check.telegram.groups.length !== 1 || check.telegram.groups[0].id !== groupId || check.approved_accounts.length !== 5) {
  throw new Error("config count validation failed");
}

for (const account of check.approved_accounts) {
  const strategy = account.profile.exit_strategy;
  if (
    !account.telegram_id ||
    account.groups[0] !== groupId ||
    account.profile.slippage_bps !== 1000 ||
    strategy.take_profit_sell_pct !== 70 ||
    strategy.second_take_profit_multiple !== null ||
    strategy.trailing_stop_enabled !== false ||
    strategy.momentum_take_profit_enabled !== false
  ) {
    throw new Error(`account validation failed for ${account.username}`);
  }
}

process.stdout.write(output);
