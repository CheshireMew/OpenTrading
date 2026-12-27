// This file is generated from backend FastAPI route contracts.
// Do not edit manually.

export interface FredConfigResponse {
  configured: boolean
  managedByEnvironment: boolean
}

export interface FredConfigUpdateRequest {
  apiKey: string
}

export interface BinanceAccountConfigResponse {
  configured: boolean
  apiKeyPreview?: string
  apiSecretSet?: boolean
  markets?: Array<"spot" | "usdm" | "coinm">
  historyDays?: 7 | 30 | 90
  readOnly?: boolean | null
  checkedAt?: number | null
  ipRestricted?: boolean | null
}

export interface BinanceAccountUpdateRequest {
  apiKey?: string | null
  apiSecret?: string | null
  markets: Array<"spot" | "usdm" | "coinm">
  historyDays?: 7 | 30 | 90 | null
}

export interface BinanceTradeHistoryResponse {
  symbol: string
  start: number
  end: number
  updatedAt: number
  trades: Array<BinanceAccountTrade>
  sources: Array<string>
  complete: boolean
  warnings: Array<string>
}

export interface DataHealthResponse {
  status: "healthy" | "degraded" | "empty"
  checkedAt: string
  databaseRevision?: string | null
  sources?: Array<DataSourceHealthResponse>
  summary?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
}

export interface AlphaPilotSyncResponse {
  status: "disabled" | "running" | "started"
}

export interface DataRepairResponse {
  action: string
  status: "completed" | "partial" | "failed"
  startedAt: string
  completedAt: string
  detail: string
  result?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  coverage?: DataRepairCoverageResponse | null
}

export interface DataRepairCommand {
  action: "verify_database" | "refresh_binance_snapshot" | "hydrate_symbol_history" | "evaluate_research_alerts" | "evaluate_trade_signals"
  symbol?: string | null
  timeframe?: string
  days?: number
}

export interface SystemConfigResponse {
  version: string
  exchange: string
  symbols: Array<string>
  timeframe: string
  indicators: SystemIndicatorConfigResponse
  runtime: SystemRuntimeConfigResponse
}

export interface CurrencyRatesResponse {
  base: string
  rates: { [key: string]: number }
  supported: Array<DisplayCurrencyResponse>
  aliases?: { [key: string]: string }
  updated_at: string
  source: string
  is_fallback?: boolean
}

export interface LlmProviderConfigResponse {
  provider: string
  apiKey?: string
  apiKeySet?: boolean
  apiKeyPreview?: string
  baseUrl: string
  modelId: string
  reasoningEnabled?: boolean
  presets?: Array<LlmProviderPresetResponse>
}

export interface LlmProviderConfigUpdateRequest {
  provider: string
  apiKey?: string | null
  baseUrl?: string
  modelId?: string
  reasoningEnabled?: boolean
}

export interface BinanceAccountTrade {
  id: string
  tradeId: string
  orderId: string
  market: "spot" | "usdm" | "coinm"
  symbol: string
  time: number
  price: number
  quantity: number
  side: "BUY" | "SELL"
  positionSide: string
  realizedPnl?: number | null
  settlementAsset: string
}

export interface DataRepairCoverageResponse {
  complete: boolean
  startDate: string
  endDate: string
  missingRanges?: Array<DataRepairGapResponse>
  missingSessions?: Array<string>
}

export interface DataRepairGapResponse {
  start: string
  end: string
}

export interface DataSourceHealthResponse {
  id: string
  name: string
  status: "ready" | "stale" | "empty" | "failed" | "stopped" | "starting" | "running" | "unknown"
  recordCount: number
  coverageStart?: string | null
  coverageEnd?: string | null
  ageSeconds?: number | null
  gapCount?: number | null
  lastSuccessAt?: string | null
  lastFailureAt?: string | null
  nextRunAt?: string | null
  detail?: string
  metadata?: { [key: string]: string | number | boolean | Array<string | number | boolean | null> | { [key: string]: string | number | boolean | null } | Array<{ [key: string]: string | number | boolean | null }> | { [key: string]: Array<string | number | boolean | null> } | null }
  repairActions?: Array<string>
}

export interface DisplayCurrencyResponse {
  code: string
  name: string
  symbol: string
  locale: string
  fraction_digits: number
}

export interface LlmProviderPresetResponse {
  id: string
  label: string
  baseUrl: string
  defaultModel: string
  supportsReasoning?: boolean
}

export interface SystemIndicatorConfigResponse {
  ema_period: number
  rsi_period: number
  macd_fast: number
  macd_slow: number
  macd_signal: number
}

export interface SystemRuntimeConfigResponse {
  app_role: string
  database_engine: string
  database_source: string
  cache_backend: string
}

export interface GetBinanceTradeHistoryQueryParams {
  symbol: string
  days?: number | null
  refresh?: boolean
}
