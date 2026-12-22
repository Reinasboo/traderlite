const YAML = require("yaml");

const vars = JSON.parse(process.env.RAILWAY_VARS_JSON || "{}");
if (!vars.CONFIG_YAML) {
  throw new Error("CONFIG_YAML is missing");
}

const config = YAML.parse(vars.CONFIG_YAML);
const groupId = -1001928073501;
const commonExitStrategy = {
  stop_loss_pct: -60,
  first_take_profit_multiple: 4,
  second_take_profit_multiple: 10,
  take_profit_sell_pct: 60,
  second_take_profit_sell_pct: 50,
  trailing_stop_enabled: false,
  momentum_take_profit_enabled: false
};

const accounts = [
  { username: "immortalrypto", telegram_id: "280368022" },
  { username: "bnumarrr", telegram_id: "1988407637" },
  { username: "oghenesuvw", telegram_id: "919845113" },
  { username: "Charlesponzu", telegram_id: "578257989" }
];

config.telegram = config.telegram || {};
config.telegram.groups = [{ id: groupId, title: "Charlie Degens Chat", enabled: true }];
config.trade = config.trade || {};
config.trade.default_amount = "0.06 SOL";
config.trade.default_slippage_bps = 2000;
config.trade.exit_strategy = { ...config.trade.exit_strategy, ...commonExitStrategy };
config.trade.default_priority_fee = "0.0001 SOL";
config.approved_accounts = accounts.map((account) => ({
  username: account.username,
  telegram_id: account.telegram_id,
  groups: [groupId],
  enabled: true,
  profile: {}
}));

const output = YAML.stringify(config);
const check = YAML.parse(output);
if (check.telegram.groups.length !== 1 || check.telegram.groups[0].id !== groupId || check.approved_accounts.length !== 4) {
  throw new Error("config count validation failed");
}

for (const account of check.approved_accounts) {
  const strategy = check.trade.exit_strategy;
  if (
    !account.telegram_id ||
    account.groups[0] !== groupId ||
    check.trade.default_amount !== "0.06 SOL" ||
    check.trade.default_priority_fee !== "0.0001 SOL" ||
    check.trade.default_slippage_bps !== 2000 ||
    strategy.stop_loss_pct !== -60 ||
    strategy.first_take_profit_multiple !== 4 ||
    strategy.take_profit_sell_pct !== 60 ||
    strategy.second_take_profit_multiple !== 10 ||
    strategy.second_take_profit_sell_pct !== 50 ||
    strategy.trailing_stop_enabled !== false ||
    strategy.momentum_take_profit_enabled !== false
  ) {
    throw new Error(`account validation failed for ${account.username}`);
  }
}

process.stdout.write(output);
