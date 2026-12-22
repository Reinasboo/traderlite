export type Chain = "solana" | "ethereum" | "base" | "bsc";
export type TradeStatus = "bought" | "sold" | "uncertain" | "failed" | "rejected" | "skipped" | "duplicate";
export type PositionStatus = "open" | "closed";
export type ExitReason = "stop_loss" | "first_take_profit" | "second_take_profit" | "trailing_stop" | "momentum_take_profit" | "manual_close" | "external_sell";

export interface ExitStrategy {
  stop_loss_pct: number;
  first_take_profit_multiple: number;
  second_take_profit_multiple?: number | null;
  take_profit_sell_pct: number;
  second_take_profit_sell_pct?: number;
  trailing_stop_enabled: boolean;
  trailing_drawdown_pct: number;
  momentum_take_profit_enabled: boolean;
  momentum_min_multiple: number;
  momentum_negative_change_5m_pct: number;
}

export interface DetectedToken {
  chain: Chain;
  contract: string;
  source: "raw" | "pump.fun" | "gmgn" | "photon" | "dexscreener" | "birdeye";
  original: string;
}

export interface TraderIdentity {
  username?: string;
  telegramId?: string;
  displayName?: string;
}

export interface TradeIntent {
  token: DetectedToken;
  trader: TraderIdentity;
  amount: string;
  slippageBps: number;
  priorityFee: string;
  delayMs: number | "random";
  exitStrategy: ExitStrategy;
  messageId: string;
  receivedAt: number;
}

export interface MarketSnapshot {
  priceSource?: "gmgn" | "jupiter";
  chain: Chain;
  contract: string;
  priceUsd: number;
  developer?: string;
  liquidityUsd?: number;
  marketCapUsd?: number;
  volume5mUsd?: number;
  volume1hUsd?: number;
  priceChange5mPct?: number;
  priceChange1hPct?: number;
  sampledAt: number;
}

export interface Position {
  id: number;
  chain: Chain;
  contract: string;
  traderUsername?: string;
  traderId?: string;
  entryPriceUsd: number;
  currentPriceUsd: number;
  peakPriceUsd: number;
  amount: string;
  tokenQuantity?: number;
  investmentUsd?: number;
  remainingPct: number;
  status: PositionStatus;
  entryTxHash?: string;
  exitTxHash?: string;
  pnlPct: number;
  pnlUsd?: number;
  realizedPnlPct: number;
  realizedPnlUsd?: number;
  realizedPnlSol?: number;
  investmentSol?: number;
  signalPriceUsd?: number;
  receiptPending?: boolean;
  exitStrategy?: ExitStrategy;
  nativeExits?: boolean;
  exitPending?: boolean;
  walletReview?: string;
  lastExitReason?: ExitReason;
  momentumTaken?: boolean;
  wallet?: string;
  slippageBps?: number;
  priorityFee?: string;
  firstTargetTaken: boolean;
  secondTargetTaken: boolean;
  trailingActive: boolean;
  openedAt: number;
  closedAt?: number;
}
