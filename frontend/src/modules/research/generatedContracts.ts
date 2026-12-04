// This file is generated from backend FastAPI route contracts.
// Do not edit manually.

export interface ResearchNotePageResponse {
  items: Array<ResearchNoteResponse>
  total: number
  offset: number
  limit: number
}

export interface MarketScreenerRunResponse {
  id: string
  screenerId: string
  filters: MarketScreenerFilters
  resultItems?: Array<{ [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }>
  resultCount: number
  snapshotAsOf: string
  evaluatedAt: string
  historicalReplay?: boolean
}

export interface MarketScreenerFilters {
  market?: "spot" | "usdm" | "all"
  quoteAsset?: string
  minPriceChangePct?: number | null
  maxPriceChangePct?: number | null
  minQuoteVolume?: number | null
  maxFundingRatePct?: number | null
  minBreakoutScore?: number | null
  minOiChange1hPct?: number | null
  minRsi?: number | null
  maxRsi?: number | null
  includeWeb3?: boolean
  web3ChainId?: string | null
  maxWeb3RiskLevel?: number | null
  symbols?: Array<string>
  limit?: number
}

export interface SavedMarketScreenerListResponse {
  items?: Array<SavedMarketScreenerResponse>
}

export interface SavedMarketScreenerResponse {
  id: string
  name: string
  description: string
  filters: MarketScreenerFilters
  version: number
  archivedAt?: string | null
  createdAt: string
  updatedAt: string
}

export interface SavedMarketScreenerCreateCommand {
  name: string
  description?: string
  filters: MarketScreenerFilters
}

export interface SavedMarketScreenerUpdateCommand {
  name: string
  description?: string
  filters: MarketScreenerFilters
  expectedVersion: number
}

export interface ResearchArchiveCommand {
  expectedVersion: number
}

export interface MarketScreenerRunCommand {
  asOf?: string | null
}

export interface MarketScreenerRunPageResponse {
  items?: Array<MarketScreenerRunResponse>
  total: number
}

export interface AssetResearchResponse {
  symbol: string
  assetClass: "crypto" | "index" | "cash" | "web3"
  timeframe: string
  currentPrice?: number | null
  updatedAt: string
  indicators?: IndicatorSummaryResponse | null
  history?: Array<OhlcvPointResponse>
  marketContext?: AssetMarketContext
  watchItems?: Array<ResearchWatchItemResponse>
  notes?: Array<ResearchNoteResponse>
  notesTotal?: number
  alerts?: Array<ResearchAlertResponse>
  events?: Array<ResearchEventResponse>
  signals?: Array<TradeSignalResponse>
  issues?: Array<string>
}

export interface TradeSignalPageResponse {
  items?: Array<TradeSignalResponse>
  total: number
  offset: number
  limit: number
}

export interface TradeSignalStatsResponse {
  overall: TradeSignalStatGroupResponse
  bySource?: Array<TradeSignalStatGroupResponse>
  byStrategy?: Array<TradeSignalStatGroupResponse>
  confidenceCalibration?: Array<TradeSignalConfidenceBucketResponse>
}

export interface TradeSignalEvaluationRunResponse {
  evaluatedAt: string
  candidateCount: number
  evaluatedCount: number
  resolvedCount: number
  unavailableCount: number
}

export interface TradeSignalEvaluationCommand {
  signalId?: string | null
  force?: boolean
}

export interface TradeSignalResponse {
  id: string
  symbol: string
  timeframe: string
  source: string
  mode: string
  signalStatus: string
  side?: string | null
  entry?: number | null
  target?: number | null
  stop?: number | null
  riskReward?: number | null
  confidence?: number | null
  riskAmount?: number | null
  style?: string | null
  strategy?: string | null
  reason: string
  errorCode?: string | null
  currentPrice?: number | null
  entryTime?: number | null
  marketSnapshot?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  outcomeStatus: "pending" | "target_hit" | "stop_hit" | "ambiguous" | "expired" | "unavailable"
  outcomePrice?: number | null
  targetHitAt?: string | null
  stopHitAt?: string | null
  mfePct?: number | null
  maePct?: number | null
  forwardReturns?: { [key: string]: number | null }
  evaluatedAt?: string | null
  expiresAt?: string | null
  version: number
  archivedAt?: string | null
  createdAt: string
  updatedAt: string
}

export interface ResearchAlertEvaluationResponse {
  evaluatedAt: string
  ruleCount: number
  evaluatedCount: number
  triggeredCount: number
  unavailableCount: number
}

export interface ResearchAlertEvaluateCommand {
  force?: boolean
}

export interface ResearchWorkbenchResponse {
  watchlists?: Array<ResearchWatchlistResponse>
  items?: Array<ResearchWatchItemResponse>
  notes?: Array<ResearchNoteResponse>
  alerts?: Array<ResearchAlertResponse>
  events?: Array<ResearchEventResponse>
  unacknowledgedEventCount: number
}

export interface ResearchEventPageResponse {
  items?: Array<ResearchEventResponse>
  total: number
  nextCursor?: string | null
}

export interface ResearchWatchlistResponse {
  id: string
  name: string
  description: string
  position: number
  version: number
  archivedAt?: string | null
  createdAt: string
  updatedAt: string
}

export interface ResearchWatchlistCreateCommand {
  name: string
  description?: string
}

export interface ResearchWatchlistUpdateCommand {
  name: string
  description?: string
  expectedVersion: number
}

export interface ResearchWatchItemResponse {
  id: string
  watchlistId: string
  symbol: string
  assetClass: "crypto" | "index" | "cash" | "web3"
  displayName: string
  thesis: string
  targetPrice?: number | null
  invalidationPrice?: number | null
  tags?: Array<string>
  sourceContext?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  position: number
  version: number
  archivedAt?: string | null
  createdAt: string
  updatedAt: string
}

export interface ResearchWatchItemCreateCommand {
  watchlistId: string
  symbol: string
  assetClass?: "crypto" | "index" | "cash" | "web3"
  displayName?: string
  thesis?: string
  targetPrice?: number | null
  invalidationPrice?: number | null
  tags?: Array<string>
  sourceContext?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
}

export interface ResearchWatchItemUpdateCommand {
  watchlistId: string
  symbol: string
  assetClass?: "crypto" | "index" | "cash" | "web3"
  displayName?: string
  thesis?: string
  targetPrice?: number | null
  invalidationPrice?: number | null
  tags?: Array<string>
  sourceContext?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  expectedVersion: number
}

export interface ResearchNoteResponse {
  id: string
  watchItemId?: string | null
  symbol: string
  kind: "thesis" | "update" | "review" | "decision"
  title: string
  content: string
  snapshot?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  version: number
  occurredAt: string
  archivedAt?: string | null
  createdAt: string
  updatedAt: string
}

export interface ResearchNoteCreateCommand {
  watchItemId?: string | null
  symbol: string
  kind?: "thesis" | "update" | "review" | "decision"
  title: string
  content?: string
  snapshot?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  occurredAt?: string | null
}

export interface ResearchNoteUpdateCommand {
  watchItemId?: string | null
  symbol: string
  kind?: "thesis" | "update" | "review" | "decision"
  title: string
  content?: string
  snapshot?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  occurredAt?: string | null
  expectedVersion: number
}

export interface ResearchAlertResponse {
  id: string
  watchItemId?: string | null
  symbol: string
  name: string
  metric: string
  operator: "gt" | "gte" | "lt" | "lte" | "crosses" | "crosses_above" | "crosses_below" | "between" | "outside"
  threshold: number
  secondaryThreshold?: number | null
  enabled: boolean
  cooldownMinutes: number
  notificationChannels?: Array<"in_app" | "windows" | "sound" | "email" | "webhook">
  configuration?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  lastValue?: number | null
  lastEvaluatedAt?: string | null
  lastTriggeredAt?: string | null
  version: number
  archivedAt?: string | null
  createdAt: string
  updatedAt: string
}

export interface ResearchAlertCreateCommand {
  watchItemId?: string | null
  symbol: string
  name: string
  metric: string
  operator: "gt" | "gte" | "lt" | "lte" | "crosses" | "crosses_above" | "crosses_below" | "between" | "outside"
  threshold: number
  secondaryThreshold?: number | null
  enabled?: boolean
  cooldownMinutes?: number
  notificationChannels?: Array<"in_app" | "windows" | "sound" | "email" | "webhook">
  configuration?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
}

export interface ResearchAlertUpdateCommand {
  watchItemId?: string | null
  symbol: string
  name: string
  metric: string
  operator: "gt" | "gte" | "lt" | "lte" | "crosses" | "crosses_above" | "crosses_below" | "between" | "outside"
  threshold: number
  secondaryThreshold?: number | null
  enabled?: boolean
  cooldownMinutes?: number
  notificationChannels?: Array<"in_app" | "windows" | "sound" | "email" | "webhook">
  configuration?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  expectedVersion: number
}

export interface ResearchEventResponse {
  id: string
  entityType: string
  entityId?: string | null
  symbol?: string | null
  kind: string
  title: string
  body: string
  payload?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  occurredAt: string
  acknowledgedAt?: string | null
  createdAt: string
}

export interface ResearchEventAcknowledgeCommand {
  acknowledged?: boolean
}

export interface AssetMarketContext {
  spot_ticker?: BinanceTickerStatsItemResponse
  usdm_ticker?: BinanceTickerStatsItemResponse
  usdm_mark?: BinanceMarkPriceItemResponse
  [key: string]: unknown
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

export interface OhlcvPointResponse {
  timestamp: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface TradeSignalConfidenceBucketResponse {
  key: string
  minConfidence: number
  maxConfidence: number
  total: number
  resolved: number
  targetHits: number
  stopHits: number
  winRatePct?: number | null
  expectedWinRatePct?: number | null
  calibrationGapPct?: number | null
}

export interface TradeSignalStatGroupResponse {
  key: string
  total: number
  resolved: number
  targetHits: number
  stopHits: number
  ambiguous: number
  expired: number
  winRatePct?: number | null
  averageConfidence?: number | null
  averageMfePct?: number | null
  averageMaePct?: number | null
}

export interface DeleteMarketScreenerQueryParams {
  expected_version: number
}

export interface DeleteResearchAlertQueryParams {
  expected_version: number
}

export interface DeleteResearchNoteQueryParams {
  expected_version: number
}

export interface DeleteResearchWatchItemQueryParams {
  expected_version: number
}

export interface DeleteResearchWatchlistQueryParams {
  expected_version: number
}

export interface GetAssetResearchQueryParams {
  timeframe?: string
  history_days?: number
  asset_class?: string | null
  chain_id?: string | null
  platform?: string | null
}

export interface GetResearchWorkbenchQueryParams {
  event_limit?: number
  note_limit?: number
}

export interface ListMarketScreenerRunsQueryParams {
  offset?: number
  limit?: number
}

export interface ListMarketScreenersQueryParams {
  include_archived?: boolean
}

export interface ListResearchEventsQueryParams {
  kind?: string | null
  unacknowledged_only?: boolean
  since?: string | null
  limit?: number
  cursor?: string | null
}

export interface ListResearchNotesQueryParams {
  symbol: string
  offset?: number
  limit?: number
}

export interface ListTradeSignalsQueryParams {
  symbol?: string | null
  outcome_status?: string | null
  source?: string | null
  include_archived?: boolean
  offset?: number
  limit?: number
}
