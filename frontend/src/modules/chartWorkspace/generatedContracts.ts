// This file is generated from backend FastAPI route contracts.
// Do not edit manually.

export interface ChartDerivatives {
  schema_version: "chart.derivatives.v1"
  exchange: "binance"
  market: "usdm"
  symbol: string
  base_asset: string
  quote_asset: string
  interval: "1h"
  window_hours: number
  as_of: number
  fetched_at: number
  window_start: number
  history_start: number
  sources: Array<DerivativesSource>
  points: Array<DerivativesPoint>
  funding: Array<DerivativesFunding>
  metrics: Array<DerivativesMetric>
  collection: DerivativesCollection
}

export interface DerivativesCollection {
  enabled?: boolean
  last_attempt?: number | null
  last_success?: number | null
  state?: string
}

export interface ChartIntervalWindow {
  time: number
  closeTime: number
}

export interface ChartTrades {
  symbol: ChartSymbol
  trades: Array<ChartTrade>
  source: "binance:individual-trades"
  observed_at: number
  next_before?: string | null
  next_after?: string | null
  history_exhausted?: boolean
}

export interface ChartFootprints {
  symbol: ChartSymbol
  source?: string
  observed_at: number
  footprints: Array<NativeFootprint>
  sessions?: Array<FootprintSession>
}

export interface FootprintRequest {
  symbol: string
  windows: Array<FootprintWindow>
  ticks_per_row?: number
  max_ticks?: number
  cutoff?: number | null
  include_session?: boolean
}

export interface ChartTickBars {
  symbol: ChartSymbol
  timeframe: "1T" | "10T" | "100T" | "1000T"
  bars: Array<ChartTickBar>
  source: "binance:individual-trades" | "binance:individual-and-aggregate-trades"
  observed_at: number
  next_before?: string | null
  next_after?: string | null
  history_exhausted?: boolean
}

export interface TechnicalPreview {
  spec: TechnicalSpec
  symbol: ChartSymbol
  through: number
  barCount: number
  sourceBarCount?: number | null
  alerts?: Array<TechnicalAlertEvent>
  warnings?: Array<string>
  checkpoint?: TpoCheckpoint | null
}

export interface TechnicalPreviewRequest {
  symbol: string
  spec: TechnicalSpec
}

export interface PushOptions {
  publicKey: string
  maxRules?: number
  maxPayloadBytes?: number
  technical?: boolean
  emailConfigured?: boolean
  emailVerification?: boolean
  webhooks?: boolean
}

export interface PushDeviceState {
  revision: number
  enabled: boolean
  rules: Array<PushRuleState>
  events: Array<PushEvent>
  verifiedEmails?: Array<string>
  deliveries?: Array<AlertDeliveryState>
  pushActive?: boolean
}

export interface PushDeviceWrite {
  expectedRevision: number
  subscription?: PushSubscription | null
  rules: Array<PushPriceRule | PushTechnicalRule>
  acknowledged?: Array<string>
}

export interface EmailVerificationState {
  id: string
  email: string
  expiresAt: number
  retryAfter?: number
}

export interface EmailVerificationRequest {
  email: string
}

export interface EmailVerificationConfirm {
  id: string
  code: string
}

export interface AlertDeliveryPage {
  items: Array<AlertDeliveryState>
  nextCursor?: string | null
}

export interface AlertDeliveryState {
  id: string
  eventId: string
  ruleId: string
  channel: "email" | "webhook"
  status: "pending" | "sent" | "failed" | "cancelled"
  attempts: number
  error?: string
  updatedAt: number
  createdAt: number
  retryAt?: number | null
  title?: string
}

export interface PersonalSyncLimits {
  maxVaultBytes: number
  maxBlobBytes?: number
  maxManifestBytes?: number
  maxBlobs?: number
}

export interface PersonalSyncState {
  revision: number
  manifest: string | null
  updatedAt: number
  bytesUsed: number
}

export interface PersonalSyncCommit {
  expectedRevision: number
  manifest: string
  blobs: Array<string>
}

export interface PersonalSyncBlob {
  data: string
}

export interface ChartSymbol {
  id: string
  symbol: string
  name: string
  exchange: string
  market: "spot" | "usdm" | "coinm" | "alpha" | "web3" | "index" | "fx" | "commodity" | "stock" | "etf"
  currency: string
  timeframes: Array<string>
  close_only?: boolean
  timezone?: string
  session?: string
  metadata?: { [key: string]: unknown }
  aliases?: Array<string>
}

export interface ChartBars {
  symbol: ChartSymbol
  timeframe: string
  bars: Array<ChartBar>
  source: string
  observed_at?: number | null
  replay_coverage?: ReplayCoverage | null
}

export interface ChartMinuteHistory {
  symbol: ChartSymbol
  rows: Array<Array<number>>
}

export interface ChartQuote {
  id: string
  price?: number | null
  change?: number | null
  change_pct?: number | null
  basis?: string
  updated_at: number
  error?: string | null
}

export interface FundingSettlements {
  items: Array<FundingSettlement>
  next_start?: number | null
}

export interface PineCurrencyRates {
  from_currency: string
  to_currency: string
  rates: Array<CurrencyRatePoint>
  sources?: Array<CurrencyRateSource>
  nominal_currencies?: Array<string>
}

export interface PineSeedData {
  source: string
  symbol: string
  metadata: { [key: string]: unknown }
  bars: Array<ChartBar>
  sources: Array<PineDataSource>
  warnings?: Array<string>
}

export interface PineExternalData {
  kind: "financial" | "economic" | "dividends" | "splits" | "earnings"
  symbol: string
  field: string
  period?: string
  points: Array<PineDataPoint>
  currency?: string
  unit?: string
  sources: Array<PineDataSource>
  warnings?: Array<string>
}

export interface PatternSearchJob {
  id: string
  created_at: number
  status?: "queued" | "running" | "completed" | "cancelled" | "failed"
  request: PatternSearchRequest
  progress?: PatternSearchProgress
  result?: PatternSearchResult | null
  error?: string | null
}

export interface PatternSearchRequest {
  symbol: string
  timeframe: string
  end: number
  bars?: number
  start?: number | null
  search_start?: number | null
  search_end?: number | null
  horizon?: number
  top_k?: number
  match_amplitude?: boolean
}

export interface PineCapabilities {
  engine?: string
  version?: string
  versions?: Array<number>
  supported: Array<string>
  limited: Array<string>
  unsupported: Array<string>
}

export interface PineRun {
  id: string
  status: "queued" | "loading" | "running" | "completed" | "failed" | "cancelled" | "interrupted"
  progress?: PineProgress | null
  created_at: number
  request: PineRunRequest
  recording?: "report" | "research"
  error?: string | null
  summary?: { [key: string]: unknown }
  provenance?: { [key: string]: unknown }
}

export interface PineRunPage {
  items?: Array<PineRun>
  total: number
  offset: number
  limit: number
}

export interface PineRunDeleteResponse {
  deleted: number
}

export interface PineRunDeleteRequest {
  ids: Array<string>
}

export interface PineRunRequest {
  script_id: string
  script_version: number
  script_source?: string | null
  script_name?: string | null
  symbol: string
  timeframe: string
  start: number
  end: number
  inputs?: { [key: string]: unknown }
  props?: { [key: string]: unknown }
  libraries?: { [key: string]: string }
}

export interface PineRecords {
  items: Array<{ [key: string]: unknown }>
  total: number
  offset: number
}

export interface WorkspaceDocument {
  id: string
  name: string
  version: number
  data: { [key: string]: unknown }
  updated_at: number
  readonly?: boolean
}

export interface WorkspaceWrite {
  name: string
  data: { [key: string]: unknown }
  expected_version?: number
}

export interface AlertRemoteDelivery {
  email?: string | null
  webhook?: AlertWebhook | null
}

export interface AlertWebhook {
  url: string
  headers?: { [key: string]: string }
  secret?: string
  message?: string
}

export interface ChartBar {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume?: number
  closeTime: number
  closed: boolean
  closeOnly?: boolean
  sessionStart?: number | null
  sessionEnd?: number | null
}

export interface ChartTickBar {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume?: number
  closeTime: number
  closed: boolean
  closeOnly?: boolean
  sessionStart?: number | null
  sessionEnd?: number | null
  key: string
  firstTradeId: string
  lastTradeId: string
  tradeCount: number
  buyVolume: number
  sellVolume: number
}

export interface ChartTrade {
  id: string
  time: number
  price: number
  quantity: number
  quoteQuantity: number
  buyerMaker: boolean
}

export interface CurrencyRatePoint {
  time: number
  rate: number
  expires_at?: number | null
}

export interface CurrencyRateSource {
  symbol: string
  provider: string
  snapshot_hash: string
  coverage: string
}

export interface DerivativesFunding {
  time: number
  rate_pct: number
  interval_hours?: number | null
}

export interface DerivativesMetric {
  id: string
  value?: number | null
  unit: string
  change_pct?: number | null
  percentile?: number | null
  samples?: number
  complete?: boolean
}

export interface DerivativesPoint {
  time: number
  spot_price?: number | null
  perp_price?: number | null
  oi?: number | null
  oi_notional?: number | null
  spot_volume?: number | null
  perp_volume?: number | null
  spot_delta?: number | null
  perp_delta?: number | null
  spot_cvd?: number | null
  perp_cvd?: number | null
  premium_pct?: number | null
  basis_pct?: number | null
  index_basis_pct?: number | null
  official_basis_pct?: number | null
  global_ratio?: number | null
  top_accounts?: number | null
  top_positions?: number | null
  taker_ratio?: number | null
  perp_taker_ratio?: number | null
  spot_buy?: number | null
  spot_sell?: number | null
  perp_buy?: number | null
  perp_sell?: number | null
}

export interface DerivativesSource {
  id: string
  endpoint: string
  state: "ok" | "stored" | "partial" | "unavailable"
  records?: number
  first_time?: number | null
  last_time?: number | null
  stored_first_time?: number | null
  stored_last_time?: number | null
}

export interface FootprintLevel {
  price: number
  buyVolume: number
  sellVolume: number
  tradeCount: number
}

export interface FootprintSession {
  sessionStart: number
  beforeKey?: string | null
  beforeTime: number
  throughTradeId?: string | null
  buyVolume: number
  sellVolume: number
  complete: boolean
}

export interface FootprintWindow {
  key?: string | null
  time: number
  closeTime: number
  firstTradeId?: string | null
  lastTradeId?: string | null
  after?: string | null
}

export interface FundingSettlement {
  time: number
  rate: number
  markPrice: number
}

export interface NativeFootprint {
  key?: string | null
  time: number
  closeTime: number
  rowSize: number
  rows: Array<FootprintLevel>
  firstTradeId?: string | null
  lastTradeId?: string | null
  after?: string | null
  tradeCount?: number
  buyVolume?: number
  sellVolume?: number
  minDelta?: number
  maxDelta?: number
  complete: boolean
}

export interface PatternMatch {
  start: number
  end: number
  similarity: number
  change_pct: number
  future_change_pct: number
  bars: Array<ChartBar>
  future: Array<ChartBar>
}

export interface PatternSearchProgress {
  phase?: "loading_query" | "loading_history" | "ranking"
  completed?: number
  total?: number | null
  examined_bars?: number
}

export interface PatternSearchResult {
  symbol: ChartSymbol
  timeframe: string
  query: Array<ChartBar>
  matches: Array<PatternMatch>
  search_start: number
  search_end: number
  available_start?: number | null
  available_end?: number | null
  examined_bars?: number
  examined_windows?: number
  skipped_gaps?: number
  partial?: boolean
  sources?: Array<string>
  algorithm?: string
}

export interface PineDataPoint {
  time: number
  value: number | null
  session_time?: number | null
}

export interface PineDataSource {
  provider: string
  symbol: string
  url: string
  snapshot_hash: string
}

export interface PineProgress {
  phase: "loading" | "computing" | "saving"
  mode: "indeterminate" | "measured"
  completed?: number | null
  total?: number | null
  unit?: "candles" | null
}

export interface PushEvent {
  id: string
  ruleId: string
  ruleVersion: number
  title: string
  body: string
  symbol: string
  time: number
  price?: number | null
  once: boolean
  kind?: "price" | "technical"
  timeframe?: string | null
  technicalType?: string | null
  sourceEvent?: { [key: string]: string | number | null } | null
  createdAt?: number | null
}

export interface PushKeys {
  p256dh: string
  auth: string
}

export interface PushPriceRule {
  kind: "price"
  id: string
  version: number
  symbol: string
  name: string
  operator: "gt" | "gte" | "lt" | "lte" | "crosses" | "crosses_above" | "crosses_below"
  threshold: number
  once?: boolean
  cooldownMinutes?: number
  initialPrice?: number | null
  expiresAt?: number | null
  push?: boolean
  remote?: AlertRemoteDelivery | null
  local?: boolean
}

export interface PushRuleState {
  id: string
  version: number
  enabled: boolean
  lastValue?: number | null
  lastTriggeredAt?: number | null
  kind?: "price" | "technical"
  technicalState?: string | null
  technicalErrors?: string | null
}

export interface PushSubscription {
  endpoint: string
  keys: PushKeys
}

export interface PushTechnicalRule {
  kind: "technical"
  id: string
  version: number
  symbol: string
  name: string
  technical: string
  technicalState?: string
  once?: boolean
  cooldownMinutes?: number
  expiresAt?: number | null
  push?: boolean
  remote?: AlertRemoteDelivery | null
  local?: boolean
}

export interface ReplayCoverage {
  complete: boolean
  non_trading_ranges?: Array<ReplayRange>
  missing_ranges?: Array<ReplayRange>
  next_start?: number | null
  sparse?: boolean
}

export interface ReplayRange {
  start: number
  end: number
}

export interface TechnicalAlertEvent {
  id: string
  time: number
  bar_time: number
  type: string
  title: string
  message: string
  price?: number | null
  quantity?: number | null
  direction?: number | null
}

export interface TechnicalCondition {
  left: "close" | "rsi" | "sma" | "ema" | "volume" | "footprint_delta" | "footprint_buy_volume" | "footprint_sell_volume" | "footprint_total_volume" | "footprint_buy_imbalance" | "footprint_sell_imbalance" | "footprint_stacked_buy" | "footprint_stacked_sell"
  period?: number | null
  basis?: "open" | "high" | "low" | "close" | "hl2" | "hlc3" | "ohlc4"
  operator: "gt" | "gte" | "lt" | "lte" | "crosses" | "crosses_above" | "crosses_below" | "between" | "outside" | "enters" | "exits" | "moves_up" | "moves_down" | "moves_up_percent" | "moves_down_percent"
  lookback?: number | null
  right?: "number" | "close" | "rsi" | "sma" | "ema" | "trendline"
  right_period?: number | null
  value?: number | null
  second?: number | null
  time1?: number | null
  time2?: number | null
  price1?: number | null
  price2?: number | null
  bar_key1?: string | null
  bar_key2?: string | null
  bar_offset1?: number | null
  bar_offset2?: number | null
}

export interface TechnicalFootprint {
  calculation?: "aggregated" | "ticks"
  ticksPerRow: number
  valueAreaPct?: number
  imbalancePct?: number
  stackedLevels?: number
  maxTicks?: number
}

export interface TechnicalHeikinAshi {
  type: "heikinashi"
}

export interface TechnicalPriceChart {
  type: "renko" | "range" | "linebreak" | "kagi" | "pnf"
  method?: "traditional" | "atr" | "percentage"
  source?: "close" | "ohlc"
  boxSize?: number
  atrLength?: number
  percentage?: number
  rangeTicks?: number
  reversal?: number
  lines?: number
  phantom?: boolean
}

export interface TechnicalSeed {
  start: number
  through: number
  checkpoint?: TpoCheckpoint | null
}

export interface TechnicalSpec {
  version: 1
  kind: "conditions" | "pine" | "strategy" | "footprint" | "tpo"
  timeframe: string
  chart?: TechnicalPriceChart | TechnicalHeikinAshi | null
  footprint?: TechnicalFootprint | null
  tpo?: TechnicalTpo | null
  combine?: "all" | "any"
  conditions?: Array<TechnicalCondition>
  source?: string
  libraries?: { [key: string]: string }
  inputs?: { [key: string]: unknown }
  props?: { [key: string]: unknown }
  title?: string
  strategy_events?: "fills" | "alerts" | "both"
  initial_bars?: number
  seed_start?: number | null
  initial_through?: number | null
  engine?: string
  symbols?: Array<string>
  seeds?: { [key: string]: TechnicalSeed }
  watchlist_name?: string
}

export interface TechnicalTpo {
  origin?: "chart" | "periodic" | "session"
  level?: "Poc" | "Vah" | "Val" | "PoorHigh" | "PoorLow" | "SinglePrints"
  timezone?: string
  periodCount?: number
  periodUnit?: "d" | "w" | "M"
  blockSize?: "5m" | "10m" | "15m" | "30m" | "1h" | "2h" | "4h"
  ticksPerRow: number
  valueAreaPct?: number
  ibBlocks?: number
  session?: "all" | "each" | "regular" | "pre" | "post" | "custom"
  sessions?: Array<TpoSession>
  extendPoc?: "none" | "untilTouch" | "forever"
  extendVah?: "none" | "untilTouch" | "forever"
  extendVal?: "none" | "untilTouch" | "forever"
  extendPoorHigh?: "none" | "untilTouch" | "forever"
  extendPoorLow?: "none" | "untilTouch" | "forever"
  extendSinglePrints?: "none" | "untilTouch" | "forever"
  splits?: Array<number>
  merges?: Array<number>
}

export interface TpoCheckpoint {
  version: 1
  symbol: string
  signature: string
  through: number
  profileThrough: number
  pendingFrom: number
  levels?: Array<TpoOpenLevel>
}

export interface TpoOpenLevel {
  id: string
  price: number
  upper?: number | null
  start: number
}

export interface TpoSession {
  start: number
  end: number
}

export interface ChartAlertDeliveriesQueryParams {
  ruleId?: string | null
  before?: string | null
  limit?: number
}

export interface ChartArchiveDocumentQueryParams {
  expected_version: number
}

export interface ChartBarsQueryParams {
  symbol: string
  timeframe: string
  limit?: number
  start?: number | null
  end?: number | null
}

export interface ChartCurrencyRatesQueryParams {
  from_currency: string
  to_currency: string
  start: number
  end: number
}

export interface ChartDerivativesQueryParams {
  symbol: string
  hours?: number
  at?: number | null
}

export interface ChartDerivativesTrackQueryParams {
  symbol: string
}

export interface ChartDocumentQueryParams {
  version?: number | null
}

export interface ChartFundingQueryParams {
  symbol: string
  start: number
  end: number
}

export interface ChartIntervalWindowQueryParams {
  symbol: string
  timeframe: string
  time: number
}

export interface ChartMinuteHistoryQueryParams {
  symbol: string
  start: number
  end: number
}

export interface ChartPineDataQueryParams {
  kind: "financial" | "economic" | "dividends" | "splits" | "earnings"
  symbol: string
  field: string
  period?: string
  start: number
  end: number
}

export interface ChartPineRecordsQueryParams {
  kind?: "equity" | "trades" | "open_trades" | "orders" | "fills" | "warnings" | "bars"
  offset?: number
  limit?: number
  sampled?: boolean
}

export interface ChartPineRunPageQueryParams {
  query?: string
  status?: "queued" | "loading" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | null
  symbol?: string | null
  offset?: number
  limit?: number
}

export interface ChartPineSeedsQueryParams {
  source: string
  symbol: string
  end: number
}

export interface ChartQuotesQueryParams {
  symbols: string
}

export interface ChartReplayBarsQueryParams {
  symbol: string
  timeframe: string
  end: number
  start?: number | null
  limit?: number
}

export interface ChartSymbolsQueryParams {
  symbol?: string | null
  wait?: boolean
}

export interface ChartSyncRemoveQueryParams {
  expectedRevision: number
}

export interface ChartTickBarsQueryParams {
  symbol: string
  timeframe?: "1T" | "10T" | "100T" | "1000T"
  limit?: number
  before?: string | null
  end?: number | null
  through?: string | null
  boundary?: "closed" | "asof" | "containing"
}

export interface ChartTradesQueryParams {
  symbol: string
  limit?: number
  before?: string | null
  after?: string | null
}

export interface SearchChartSymbolsQueryParams {
  query: string
}
