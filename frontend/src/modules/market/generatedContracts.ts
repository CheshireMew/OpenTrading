// This file is generated from backend FastAPI route contracts.
// Do not edit manually.

export interface MarketSymbolSearchResponse {
  symbol: string
  name: string
  asset_class: string
  market: string
  currency: string
  exchange?: string | null
  aliases?: Array<string>
  pricing_symbol?: string | null
  pricing_name?: string | null
  pricing_currency?: string | null
}

export interface ApiStatusResponse {
  status: string
  version: string
  framework: string
  dependencies: string
  timestamp: string
}

export interface EquityCatalogResponse {
  updated_at: string
  complete: boolean
  items: Array<EquityCatalogItemResponse>
  sources: Array<EquityCatalogSourceResponse>
  tokens?: Array<EquityTokenResponse>
}

export interface EquityScreenResponse {
  timeframe: string
  close_time: number
  items: Array<EquityScreenRowResponse>
}

export interface EquityFinancialBatchResponse {
  items: Array<EquityFinancialResponse>
}

export interface RealtimeResponse {
  symbol: string
  timestamp: string | null
  current_price: number | null
  queried_at?: string | null
  valid_until?: string | null
  source?: string
  status?: "fresh" | "stale" | "unavailable"
  indicators: IndicatorSummaryResponse
  ai_analysis: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null
  kline_data?: Array<OhlcvPointResponse>
  timeframe?: string | null
  type?: string | null
}

export interface BitcoinHalvingResponse {
  block_height: number
  block_timestamp: number
  next_halving_height: number
  estimated_at: number
  confirmed_halvings_after_2024: Array<number>
}

export interface MarketHistoryResponse {
  symbol: string
  timeframe: string
  items?: Array<OhlcvPointResponse>
  coverage?: MarketHistoryCoverageResponse
}

export interface KlineTailResponse {
  symbol: string
  timeframe: string
  timestamp: string | null
  current_price: number | null
  queried_at?: string | null
  valid_until?: string | null
  status?: "fresh" | "stale" | "unavailable"
  kline_data?: Array<OhlcvPointResponse>
}

export interface CurrentPriceResponse {
  symbol: string
  timeframe: string
  timestamp: string | null
  current_price: number | null
  source?: string
  received_at?: string | null
  queried_at?: string | null
  valid_until?: string | null
  status?: "fresh" | "stale" | "unavailable"
  market?: string
}

export interface CurrentPriceBatchResponse {
  timeframe: string
  items?: Array<CurrentPriceBatchItemResponse>
}

export interface MarketHistoryBatchResponse {
  timeframe: string
  items?: Array<MarketHistoryBatchItemResponse>
}

export interface MarketIndexResponse {
  symbol: string
  name: string
  market: string
  currency: string
  pricing_symbol?: string | null
  pricing_name?: string | null
  pricing_currency?: string | null
}

export interface MarketIndexHistoryResponse {
  symbol: string
  name: string
  market: string
  currency: string
  native_currency?: string | null
  timeframe: string
  source: string
  price_basis?: string
  pricing_symbol?: string | null
  pricing_name?: string | null
  pricing_currency?: string | null
  is_close_only?: boolean
  count: number
  data?: Array<OhlcvPointResponse>
  coverage: MarketSessionCoverageResponse
}

export interface MarketIndicatorResponse {
  indicator_id: string
  name: string
  category: string
  unit: string | null
  current_value: number | null
  last_updated: string | null
  data_lag_days?: number | null
  short_label?: string | null
  group?: string | null
  group_label?: string | null
  group_description?: string | null
  polarity?: string | null
  description?: string | null
  is_scored?: boolean | null
  history: Array<IndicatorHistoryPoint>
}

export interface BinanceMarketSourceSnapshotResponse {
  spot_ticker: BinanceTickerStatsResponse
  usdm_ticker: BinanceTickerStatsResponse
  usdm_mark: BinanceMarkPriceResponse
  load_errors?: Array<string>
  updated_at?: number
}

export interface BinanceMarketPairsResponse {
  items: Array<BinanceMarketPairResponse>
  updated_at: number
  load_errors?: Array<string>
  contract_by_spot?: { [key: string]: string }
}

export interface BinanceMarketScoresResponse {
  revision: number
  reset: boolean
  pending: number
  items: Array<BinanceBreakoutMonitorItemResponse>
  unavailable: Array<string>
  illiquid?: Array<string>
  unverified?: Array<string>
  oi_changes?: { [key: string]: number }
  oi_pending?: number
  turnover_comparisons?: { [key: string]: BinanceTurnoverComparisonResponse }
}

export interface BinanceLinkageResponse {
  revision: number
  as_of: number
  pending: number
  insufficient: Array<string>
  failed: Array<string>
  items: Array<BinanceLinkageItemResponse> | null
}

export interface BinanceLinkageRequest {
  keys: Array<string>
  since?: number
  shapes?: boolean
}

export interface BinanceMarketPageResponse {
  exchange: string
  quote_asset: string
  updated_at: number
  monitor: BinanceBreakoutMonitorResponse
  spot_boards?: { [key: string]: BinanceTickerStatsResponse }
  contract_boards?: { [key: string]: BinanceContractBoardResponse }
  load_errors?: Array<string>
  refresh_status?: BinanceMarketPageRefreshStatusResponse
}

export interface BinanceContractResearchDetailResponse {
  exchange: string
  market: string
  symbol: string
  period: string
  open_interest: BinanceOpenInterestStatsResponse
  basis: BinanceBasisResponse
  taker_volume: BinanceTakerVolumeResponse
  force_orders: BinanceForceOrderResponse
  long_short_ratio: BinanceRatioSeriesResponse
  top_trader_accounts: BinanceRatioSeriesResponse
  top_trader_positions: BinanceRatioSeriesResponse
}

export interface BinanceWeb3AddressPnlResponse {
  source: string
  leaderboard: string
  page: number
  size: number
  pages?: number | null
  items?: Array<BinanceWeb3AddressPnlItemResponse>
}

export interface BinanceWeb3HeatRankBoardsResponse {
  source: string
  leaderboard: string
  chain_id: string
  size: number
  boards?: { [key: string]: BinanceWeb3HeatRankResponse }
  formula?: { [key: string]: Array<string> }
}

export interface BinanceWeb3TokenDynamicResponse {
  source: string
  chain_id: string
  contract_address: string
  price?: number | null
  native_token_price?: number | null
  volume_24h?: number | null
  volume_24h_buy?: number | null
  volume_24h_sell?: number | null
  volume_4h?: number | null
  volume_1h?: number | null
  volume_5m?: number | null
  count_24h?: number | null
  count_24h_buy?: number | null
  count_24h_sell?: number | null
  percent_change_5m?: number | null
  percent_change_1h?: number | null
  percent_change_4h?: number | null
  percent_change_24h?: number | null
  market_cap?: number | null
  fdv?: number | null
  total_supply?: number | null
  circulating_supply?: number | null
  price_high_24h?: number | null
  price_low_24h?: number | null
  holders?: number | null
  liquidity?: number | null
  launch_time?: number | null
  top10_holders_percentage?: number | null
  kyc_holder_count?: number | null
  kol_holders?: number | null
  kol_holding_percent?: number | null
  pro_holders?: number | null
  pro_holding_percent?: number | null
  smart_money_holders?: number | null
  smart_money_holding_percent?: number | null
}

export interface BinanceWeb3TokenKlineResponse {
  source: string
  address: string
  platform: string
  interval: string
  items?: Array<BinanceWeb3TokenKlineItemResponse>
}

export interface BinanceWeb3TokenAuditResponse {
  source: string
  binance_chain_id: string
  contract_address: string
  has_result?: boolean
  is_supported?: boolean
  risk_level_enum?: string | null
  risk_level?: number | null
  buy_tax?: number | null
  sell_tax?: number | null
  is_verified?: boolean | null
  risk_items?: Array<{ [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }>
}

export interface SignalLabLiquidityResponse {
  schema_version: "signal-lab.liquidity.v1"
  score: number | null
  raw_score: number | null
  state: string
  tone: string
  coverage: number
  updated_at: string | null
  data_scope_note: string
  thresholds: SignalLabPressureThresholds
  history: Array<SignalLabPressurePoint>
  alerts: Array<string>
  indicators: Array<SignalLabIndicator>
  components: Array<SignalLabPressureComponent>
  assessment: SignalLabLiquidityAssessment
  [key: string]: unknown
}

export interface SignalLabIndicator {
  indicator_id: string
  name: string
  group_label: string
  group_description: string
  unit: string
  current_value: number | null
  last_updated: string | null
  data_lag_days: number | null
  is_stale: boolean
  is_scored: boolean
  description: string
  history: Array<SignalLabPoint>
  source_dates?: { [key: string]: string }
}

export interface SignalLabInventoryResponse {
  schema_version: "signal-lab.database.v1"
  counts: { [key: string]: number }
  price_options: Array<SignalLabMarketItem>
  market: Array<SignalLabMarketItem>
  macro: Array<SignalLabMacroItem>
  [key: string]: unknown
}

export interface SignalLabPriceResponse {
  schema_version: "signal-lab.history.v1"
  status: "ok" | "partial" | "ambiguous" | "error"
  records?: Array<SignalLabBar>
  recent_records?: Array<SignalLabBar>
  records_total?: number | null
  coverage: SignalLabCoverage
  artifact?: SignalLabDownload | null
  classifications?: Array<SignalLabClassification>
  warnings: Array<string>
  [key: string]: unknown
}

export interface SignalLabRefreshResponse {
  schema_version: "signal-lab.liquidity-refresh.v1"
  refresh: SignalLabRefreshSummary
  liquidity: SignalLabLiquidityResponse
  [key: string]: unknown
}

export interface SignalLabRefreshRequest {
}

export interface BinanceBasisItemResponse {
  symbol?: string | null
  pair?: string | null
  contract_type?: string | null
  basis?: number | null
  basis_rate?: number | null
  annualized_basis_rate?: number | null
  futures_price?: number | null
  index_price?: number | null
  timestamp?: number | null
}

export interface BinanceBasisResponse {
  exchange: string
  market: string
  items?: Array<BinanceBasisItemResponse>
}

export interface BinanceBreakoutMonitorItemResponse {
  market: string
  market_label: string
  score_source_market?: "spot" | "usdm" | null
  symbol: string
  last_price?: number | null
  mark_price?: number | null
  price_change_pct?: number | null
  quote_volume?: number | null
  funding_rate_pct?: number | null
  change_15m_pct?: number | null
  change_5m_pct?: number | null
  change_1h_pct?: number | null
  change_4h_pct?: number | null
  pullback_from_high_pct?: number | null
  range_position_pct?: number | null
  ema20_gap_15m_pct?: number | null
  ema20_gap_5m_pct?: number | null
  ema20_gap_1h_pct?: number | null
  rsi_15m?: number | null
  rsi_5m?: number | null
  rsi_1h?: number | null
  macd_hist_15m?: number | null
  macd_hist_5m?: number | null
  green_ratio_15m_pct?: number | null
  green_ratio_5m_pct?: number | null
  natural_score?: number
  momentum_score?: number
  structure_ok?: boolean
  momentum_ok?: boolean
  follow_status?: string
  verdict?: string
  reasons?: Array<string>
}

export interface BinanceBreakoutMonitorResponse {
  exchange: string
  min_rise_pct: number
  quote_asset: string
  updated_at: number
  summary?: BinanceBreakoutMonitorSummaryResponse
  items?: Array<BinanceBreakoutMonitorItemResponse>
}

export interface BinanceBreakoutMonitorSummaryResponse {
  monitored_count?: number
  natural_count?: number
  momentum_count?: number
  focus_count?: number
  advancing_count?: number
  spot_count?: number
  contract_count?: number
}

export interface BinanceContractBoardItemResponse {
  market?: string
  market_label?: string
  symbol?: string | null
  price_change_pct?: number | null
  last_price?: number | null
  quote_volume?: number | null
  mark_price?: number | null
  index_price?: number | null
  funding_rate_pct?: number | null
  open_interest?: number | null
  open_interest_value?: number | null
  oi_change_1h_pct?: number | null
  oi_change_4h_pct?: number | null
  oi_change_24h_pct?: number | null
}

export interface BinanceContractBoardResponse {
  exchange: string
  market: string
  items?: Array<BinanceContractBoardItemResponse>
}

export interface BinanceForceOrderItemResponse {
  symbol?: string | null
  side?: string | null
  price?: number | null
  avg_price?: number | null
  orig_qty?: number | null
  executed_qty?: number | null
  cum_quote?: number | null
  status?: string | null
  time?: number | null
  update_time?: number | null
}

export interface BinanceForceOrderResponse {
  exchange: string
  market: string
  items?: Array<BinanceForceOrderItemResponse>
}

export interface BinanceLinkageItemResponse {
  key: string
  price: number
  correlation: number
  recent: number | null
  beta: number
  up: BinanceShockResponse
  down: BinanceShockResponse
  peers: Array<BinancePeerResponse>
  shapes?: Array<BinanceShapePeerResponse>
  links: { [key: string]: number }
}

export interface BinanceMarkPriceItemResponse {
  symbol?: string | null
  pair?: string | null
  mark_price?: number | null
  index_price?: number | null
  estimated_settle_price?: number | null
  last_funding_rate?: number | null
  next_funding_time?: number | null
  interest_rate?: number | null
  time?: number | null
}

export interface BinanceMarkPriceResponse {
  exchange: string
  market: string
  items?: Array<BinanceMarkPriceItemResponse>
}

export interface BinanceMarketPageRefreshStatusResponse {
  snapshot_ready?: boolean
  boards_ready?: boolean
  monitor_ready?: boolean
  refreshing?: boolean
  oi_ready_count?: number
  oi_requested_count?: number
  last_refresh_started_at?: number | null
  last_refresh_completed_at?: number | null
  last_refresh_error?: string | null
}

export interface BinanceMarketPairResponse {
  market: "spot" | "usdm"
  asset_class?: "crypto" | "tradfi"
  symbol: string
  quote_asset: string
  last_price?: number | null
  price_change_pct?: number | null
  quote_volume?: number | null
  volume_usdt?: number | null
  low_volume?: boolean
  tick_size?: number | null
  coarse_tick?: boolean
  turnover_comparison?: BinanceTurnoverComparisonResponse | null
  frequent_gaps?: boolean
  mark_price?: number | null
  funding_rate_pct?: number | null
}

export interface BinanceOpenInterestStatItemResponse {
  symbol?: string | null
  pair?: string | null
  contract_type?: string | null
  sum_open_interest?: number | null
  sum_open_interest_value?: number | null
  timestamp?: number | null
}

export interface BinanceOpenInterestStatsResponse {
  exchange: string
  market: string
  items?: Array<BinanceOpenInterestStatItemResponse>
}

export interface BinancePeerResponse {
  key: string
  correlation: number
  recent: number | null
  hourly: number | null
  residual: number | null
}

export interface BinanceRatioItemResponse {
  symbol?: string | null
  pair?: string | null
  long_short_ratio?: number | null
  long_account?: number | null
  short_account?: number | null
  long_position?: number | null
  short_position?: number | null
  timestamp?: number | null
}

export interface BinanceRatioSeriesResponse {
  exchange: string
  market: string
  items?: Array<BinanceRatioItemResponse>
}

export interface BinanceShapePeerResponse {
  key: string
  correlation: number
  detrended: number
  offset_minutes: number
}

export interface BinanceShockResponse {
  events: number
  followed: number
  average_pct: number | null
  opposing_trends: number
  interrupted: number
}

export interface BinanceTakerVolumeItemResponse {
  symbol?: string | null
  pair?: string | null
  buy_sell_ratio?: number | null
  buy_vol?: number | null
  sell_vol?: number | null
  buy_vol_value?: number | null
  sell_vol_value?: number | null
  timestamp?: number | null
}

export interface BinanceTakerVolumeResponse {
  exchange: string
  market: string
  items?: Array<BinanceTakerVolumeItemResponse>
}

export interface BinanceTickerStatsItemResponse {
  symbol?: string | null
  price_change?: number | null
  price_change_pct?: number | null
  weighted_avg_price?: number | null
  last_price?: number | null
  last_qty?: number | null
  open_price?: number | null
  high_price?: number | null
  low_price?: number | null
  volume?: number | null
  quote_volume?: number | null
  open_time?: number | null
  close_time?: number | null
  count?: number | null
}

export interface BinanceTickerStatsResponse {
  exchange: string
  market: string
  items?: Array<BinanceTickerStatsItemResponse>
}

export interface BinanceTurnoverComparisonResponse {
  days: number
  median_quote_volume: number
  ratio: number
  threshold_usdt: number
  below_normal: boolean
}

export interface BinanceWeb3AddressPnlItemResponse {
  address?: string | null
  address_label?: string | null
  address_logo?: string | null
  tags?: Array<string>
  realized_pnl?: number | null
  realized_pnl_pct?: number | null
  win_rate?: number | null
  total_volume?: number | null
  total_tx_cnt?: number | null
  total_traded_tokens?: number | null
  last_activity?: number | null
}

export interface BinanceWeb3HeatRankItemResponse {
  rank?: number | null
  symbol?: string | null
  chain_id?: string | null
  contract_address?: string | null
  icon_url?: string | null
  platform?: string | null
  heat_score?: number
  ranks?: { [key: string]: number }
  components?: { [key: string]: number }
  penalties?: { [key: string]: number }
  metrics?: BinanceWeb3HeatRankMetricsResponse
  audit_info?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  sentiment?: string | null
  summary?: string | null
}

export interface BinanceWeb3HeatRankMetricsResponse {
  price?: number | null
  market_cap?: number | null
  liquidity?: number | null
  holders?: number | null
  launch_time?: number | null
  percent_change_1h?: number | null
  percent_change_24h?: number | null
  volume_1h?: number | null
  volume_4h?: number | null
  volume_24h?: number | null
  count_1h?: number | null
  count_24h?: number | null
  unique_trader_1h?: number | null
  unique_trader_24h?: number | null
  kyc_holders?: number | null
  social_hype?: number | null
  social_hype_normalized?: number | null
  smart_money_inflow?: number | null
  smart_money_traders?: number | null
  smart_money_inflow_normalized?: number | null
  smart_money_risk_level?: number | null
  meme_score?: number | null
  meme_score_normalized?: number | null
}

export interface BinanceWeb3HeatRankResponse {
  source: string
  leaderboard: string
  chain_id: string
  size: number
  items?: Array<BinanceWeb3HeatRankItemResponse>
  formula?: { [key: string]: Array<string> }
}

export interface BinanceWeb3TokenKlineItemResponse {
  open_time?: number | null
  open?: number | null
  high?: number | null
  low?: number | null
  close?: number | null
  volume?: number | null
  trade_count?: number | null
}

export interface CurrentPriceBatchItemResponse {
  symbol: string
  timeframe: string
  timestamp: string | null
  current_price: number | null
  source: string
  received_at?: string | null
  queried_at?: string | null
  valid_until?: string | null
  status?: "fresh" | "stale" | "unavailable"
  market?: string
}

export interface EquityCatalogItemResponse {
  ticker: string
  name: string
  name_zh: string
  logo_url: string | null
  asset_type: "stock" | "etf" | "index" | "unknown"
  market: string
  platforms: Array<string>
  trading_types: Array<string>
  offerings: Array<EquityOfferingResponse>
}

export interface EquityCatalogSourceResponse {
  id: string
  platform: "binance" | "okx" | "bitget"
  label: string
  trading_type: "spot" | "perpetual" | "metadata"
  status: "ok" | "stale" | "unavailable"
  count: number
  updated_at: string | null
  error: string | null
  url: string
}

export interface EquityFinancialResponse {
  ticker: string
  status: "ok" | "unsupported" | "stale" | "unavailable"
  period_end?: string | null
  filed?: string | null
  source?: string | null
  earnings_per_share?: number | null
  book_per_share?: number | null
  roe?: number | null
  gross_margin?: number | null
  liabilities_pct?: number | null
  current_ratio?: number | null
}

export interface EquityOfferingResponse {
  source_id: string
  platform: "binance" | "okx" | "bitget"
  trading_type: "spot" | "perpetual"
  product: string
  symbol: string
  quote: string
  status: string
  url: string
}

export interface EquityScreenRowResponse {
  chart_id: string
  status: "ok" | "stale" | "empty" | "unavailable"
  history_id?: string | null
  close_time?: number | null
  last_trade_time?: number | null
  count?: number
  gaps?: number
  truncated?: boolean
  price?: number | null
  change?: number | null
  rvol?: number | null
  atr?: number | null
  atr_pct?: number | null
  sma20?: number | null
  sma60?: number | null
  sma120?: number | null
  bars?: Array<Array<number>> | null
  mintick?: number | null
  mincontract?: number | null
}

export interface EquityTokenResponse {
  ticker: string
  symbol: string
  source_id: "binance_bstocks" | "binance_alpha"
  chart_id: string
  shares_per_token: number | null
}

export interface IndicatorHistoryPoint {
  date: string
  value: number
}

export interface IndicatorSummaryResponse {
  ema: number | null
  rsi: number | null
  macd: MACDResponse | null
  atr: number | null
  atr_pct?: number | null
  realized_volatility_pct?: number | null
  annualized_volatility_pct?: number | null
}

export interface MACDResponse {
  dif: number | null
  dea: number | null
  histogram: number | null
}

export interface MarketHistoryBatchItemResponse {
  symbol: string
  items?: Array<OhlcvPointResponse>
  coverage?: MarketHistoryCoverageResponse
}

export interface MarketHistoryCoverageResponse {
  complete: boolean
  missing_ranges?: Array<MarketHistoryMissingRangeResponse>
}

export interface MarketHistoryMissingRangeResponse {
  start_ts: number
  end_ts: number
}

export interface MarketSessionCoverageResponse {
  complete: boolean
  calendar: string | null
  start_date: string
  end_date: string
  expected_sessions?: Array<string>
  missing_sessions?: Array<string>
  non_trading_dates?: Array<string>
  error?: string | null
}

export interface OhlcvPointResponse {
  timestamp: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface SignalLabBar {
  date: string
  observed_at: string
  display_price: number | null
  sma_20: number | null
  sma_50: number | null
  sma_200: number | null
  rsi_14: number | null
  open: number
  high: number
  low: number
  close: number
  adjusted_close: number
  volume: number | null
}

export interface SignalLabClassification {
  classification_id: string
  name: string
}

export interface SignalLabCoverage {
  complete?: boolean | null
  missing_dates?: Array<string>
  duplicate_dates?: Array<string>
  incomplete_reasons?: Array<string>
}

export interface SignalLabDownload {
  download_url?: string | null
}

export interface SignalLabLiquidityAssessment {
  state_code: string
  state: string
  tone: string
  quality: "observed" | "partial" | "policy_transition"
  change_days: number
  metrics: { [key: string]: SignalLabLiquidityMetric }
  panels: Array<SignalLabLiquidityPanel>
  issues: Array<SignalLabLiquidityMessage>
  funding_median_bp: number | null
  policy_transition: boolean
  buffer_ratio_pct: number | null
  rules: { [key: string]: number }
}

export interface SignalLabLiquidityMessage {
  code: string
  params: { [key: string]: string | number }
}

export interface SignalLabLiquidityMetric {
  value: number | null
  delta: number | null
  change_pct: number | null
  date: string | null
  baseline_date: string | null
  available: boolean
  source_dates: { [key: string]: string }
}

export interface SignalLabLiquidityPanel {
  id: "supply" | "funding" | "buffer" | "market"
  status: string
  messages: Array<SignalLabLiquidityMessage>
  source_dates: { [key: string]: string }
}

export interface SignalLabMacroItem {
  indicator_id: string
  name: string
  provider: string
  frequency: string
  start_at: string | null
  end_at: string | null
  row_count: number
}

export interface SignalLabMarketItem {
  symbol: string
  timeframe: string
  price_source: string
  data_hash: string
  first_opened_at: string | null
  last_opened_at: string | null
  row_count: number
}

export interface SignalLabPoint {
  date: string
  value: number
}

export interface SignalLabPressureComponent {
  indicator_id: string
  score: number | null
  z_score: number | null
  percentile: number | null
  effective_weight: number
  contribution: number | null
  change_pct?: number | null
  change_value?: number | null
  missing_reason?: string | null
}

export interface SignalLabPressurePoint {
  date: string
  score: number
}

export interface SignalLabPressureThresholds {
  p20: number
  p50: number
  p80: number
  sample_size: number
}

export interface SignalLabRefreshSummary {
  series_count: number
  row_count: number
}

export interface GetBinanceMarketContractDetailQueryParams {
  symbol: string
  period?: string
  limit?: number
}

export interface GetBinanceMarketKlinesQueryParams {
  symbol: string
  market?: string
  interval?: string
  limit?: number
  start_time?: number | null
  end_time?: number | null
}

export interface GetBinanceMarketPageQueryParams {
  min_rise_pct?: number
  limit?: number
  quote_asset?: string
}

export interface GetBinanceMarketScoresQueryParams {
  since?: number
  min_change_pct?: number
  asset_class?: "crypto" | "tradfi" | "all"
  view_id?: string
  priority?: string
}

export interface GetBinanceWeb3AddressPnlRankQueryParams {
  chain_id: string
  period?: string
  tag?: string
  page_no?: number
  page_size?: number
}

export interface GetBinanceWeb3HeatRankBoardsQueryParams {
  chain_id?: string | null
  size?: number
}

export interface GetBinanceWeb3TokenAuditQueryParams {
  binance_chain_id: string
  contract_address: string
}

export interface GetBinanceWeb3TokenDynamicQueryParams {
  chain_id: string
  contract_address: string
}

export interface GetBinanceWeb3TokenKlineQueryParams {
  address: string
  platform: string
  interval?: string
  limit?: number
  from_time?: number | null
  to_time?: number | null
  pm?: string | null
}

export interface GetCurrentPriceBatchQueryParams {
  symbols: Array<string>
  timeframe?: string
}

export interface GetCurrentPriceQueryParams {
  symbol: string
  timeframe?: string
}

export interface GetEquityCatalogQueryParams {
  refresh?: boolean
}

export interface GetEquityFinancialsQueryParams {
  tickers: string
}

export interface GetEquityScreenQueryParams {
  symbols: string
  timeframe?: "5m" | "15m" | "1h" | "4h" | "1d"
  close_time?: number | null
  bars?: boolean
}

export interface GetIndexHistoryQueryParams {
  symbol: string
  timeframe?: string
  start_date?: string
  end_date?: string | null
}

export interface GetIndexPricingHistoryQueryParams {
  symbol: string
  timeframe?: string
  start_date?: string
  end_date?: string | null
}

export interface GetKlineTailQueryParams {
  symbol: string
  timeframe: string
  limit?: number
}

export interface GetLatestKlinesQueryParams {
  symbol: string
  timeframe: string
  limit?: number
}

export interface GetMarketFullHistoryBatchQueryParams {
  symbols: Array<string>
  timeframe?: string
  start_date?: string
  fetch_policy?: "cache_only" | "hydrate"
}

export interface GetMarketFullHistoryQueryParams {
  symbol: string
  timeframe?: string
  start_date?: string
  fetch_policy?: "cache_only" | "hydrate"
}

export interface GetMarketHistoryQueryParams {
  symbol: string
  timeframe: string
  end_ts: number
  limit?: number
}

export interface GetMarketIndicatorsQueryParams {
  category?: string | null
  days?: number
}

export interface GetMarketObservationsQueryParams {
  symbols: string
  extended?: boolean
}

export interface GetRealtimeAnalysisQueryParams {
  symbol: string
  timeframe?: string | null
  limit?: number | null
  use_ai?: boolean
}

export interface ListMarketSymbolsQueryParams {
  wait?: boolean
}

export interface SignalLabLiquidityIndicatorQueryParams {
  indicator_id: string
  days?: number
}

export interface SignalLabLiquidityQueryParams {
  days?: number
  change_days?: number
}

export interface SignalLabPriceDownloadQueryParams {
  instrument: string
  start: string
  end: string
  basis?: "raw" | "adjusted"
  snapshot?: string | null
}

export interface SignalLabPriceHistoryQueryParams {
  instrument: string
  start: string
  end: string
  basis?: "raw" | "adjusted"
  snapshot?: string | null
  limit?: number
}
