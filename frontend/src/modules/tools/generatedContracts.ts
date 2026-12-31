// This file is generated from backend FastAPI route contracts.
// Do not edit manually.

export interface ComparisonStatus {
  status: "not_started" | "running" | "stopped"
  symbol: string
  timeframe?: "4h" | "1m"
  initial_equity: number
  commission_pct: number
  recipe_version: string
  started_at: number | null
  updated_at: number | null
  stopped_at: number | null
  price: number | null
  last_error: string | null
  can_start: boolean
  can_stop: boolean
  refresh_interval_seconds?: number | null
  accounts: Array<ComparisonAccount>
}

export interface ComparisonCurve {
  points: Array<ComparisonCurvePoint>
}

export interface ComparisonHistory {
  symbol: string
  timeframe: "1m" | "4h"
  initial_equity: number
  commission_pct: number
  recipe_version: string
  start: number
  end: number
  bars: number
  data_hash: string
  accounts: Array<ComparisonAccount>
  points: Array<ComparisonCurvePoint>
  fills: Array<ComparisonFill>
  supplement_bars?: { [key: string]: number } | null
  supplement_fills?: Array<ComparisonFill>
}

export interface ComparisonFills {
  items: Array<ComparisonFill>
  next_offset: number | null
}

export interface ComparisonStartCommand {
  initial_equity: 100000
}

export interface ComparisonStopCommand {
  close_positions: true
}

export interface ToolsPageContractResponse {
  dca_defaults: SimulateDcaCommand
  dca_strategies: Array<"standard" | "ema_deviation" | "rsi_dynamic" | "ahr999" | "fear_greed" | "value_averaging">
  dca_multiplier_default: number
  dca_max_days: number
  compare_defaults: ComparePairsCommand
}

export interface DCAResponse {
  symbol: string
  asset_class?: string | null
  price_basis?: string | null
  execution_price_basis?: "hour_open" | "daily_close"
  pricing_symbol?: string | null
  pricing_name?: string | null
  pricing_currency?: string | null
  data_quality: "exchange" | "synthetic_and_exchange_proxy" | "index_proxy"
  start_date: string
  end_date: string
  target_time: string
  total_days: number
  total_invested: number
  final_value: number
  total_coins: number
  roi: number | null
  gross_invested?: number | null
  total_withdrawn?: number | null
  average_cost: number
  profit_loss: number
  current_price: number
  history: Array<DCAHistoryPointResponse>
  profit_pct?: number | null
}

export interface SimulateDcaCommand {
  symbol?: string
  amount?: number
  start_date?: string | null
  investment_time?: string
  timezone?: string
  days?: number | null
  strategy?: "standard" | "ema_deviation" | "rsi_dynamic" | "ahr999" | "fear_greed" | "value_averaging"
  strategy_params?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
}

export interface PairCompareToolResponse {
  symbol_a: string
  symbol_b: string
  data_a: Array<ToolCandlestickPointResponse>
  data_b: Array<ToolCandlestickPointResponse>
  ratio_ohlc: Array<ToolCandlestickPointResponse>
  ratio_symbol: string
  ratio_price_basis?: "exchange_pair" | "inverse_exchange_pair" | "sampled_open_close"
  ratio_source_symbol?: string | null
  ratio_source_exchange?: string | null
  ratio_sample_timeframe?: string | null
  timeframe?: string | null
  relative_strength?: number | null
  statistics: PairCompareStatisticsResponse
}

export interface ComparePairsCommand {
  symbol_a?: string
  symbol_b?: string
  days?: number
  timeframe?: string
}

export interface ComparisonAccount {
  id: "donchian" | "momentum" | "neutral" | "aroon_v2" | "supertrend" | "ema20_5m" | "structure_1h" | "buy_hold"
  name: string
  equity: number
  return_pct: number
  max_drawdown_pct: number
  fees: number
  realized_pnl: number
  closed_trades: number
  quantity: number
  position: "long" | "short" | "flat"
  entry_price: number | null
  stop: number | null
  pending: "entry" | "exit" | null
  annualized_return_pct?: number | null
  timeframe?: "4h" | "5m" | "1h"
  initial_equity?: number
  observed_at?: number | null
}

export interface ComparisonCurvePoint {
  time: number
  donchian: number | null
  momentum: number | null
  buy_hold: number | null
  aroon_v2: number | null
  supertrend: number | null
  neutral?: number | null
  ema20_5m?: number | null
  structure_1h?: number | null
}

export interface ComparisonFill {
  sequence: number
  sleeve: "donchian" | "momentum" | "neutral" | "aroon_v2" | "supertrend" | "ema20_5m" | "structure_1h" | "buy_hold"
  time: number
  side: "buy" | "sell"
  kind: "entry" | "exit"
  price: number
  quantity: number
  fee: number
  reason: "entry" | "signal" | "stop" | "tracking_stopped" | "zone_failure" | "opposite_pattern"
  realized_pnl: number | null
  equity: number
  supplement_exchange?: string | null
}

export interface DCAHistoryPointResponse {
  execution_time?: string | null
  date: string
  price: number
  invested: number
  value: number
  coins: number
  roi: number | null
  gross_invested?: number | null
  total_withdrawn?: number | null
  avg_cost: number
}

export interface PairCompareStatisticsResponse {
  aligned_points: number
  symbol_a_return_pct?: number | null
  symbol_b_return_pct?: number | null
  excess_return_pct?: number | null
  return_correlation?: number | null
  ratio_change_pct?: number | null
}

export interface ToolCandlestickPointResponse {
  time: number
  open: number
  high: number
  low: number
  close: number
}

export interface GetStrategyComparisonCurveQueryParams {
  since?: number | null
  until?: number | null
  limit?: number
}

export interface GetStrategyComparisonFillsQueryParams {
  offset?: number
  limit?: number
}

export interface GetStrategyComparisonHistoryQueryParams {
  since?: number | null
  until?: number | null
  limit?: number
}
