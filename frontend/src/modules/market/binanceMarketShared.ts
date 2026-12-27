import type {
  BinanceBreakoutMonitorItemResponse,
  BinanceBreakoutMonitorResponse,
  BinanceMarketPairResponse,
} from './contracts'
import { isRecord, readBoolean, readEnum, readNumber, readString } from '@/composables/pageSnapshot'
import { toBaseSymbol } from './symbolCatalog'

export type MonitorMode = 'all' | 'natural' | 'momentum' | 'focus'
export type MarketFilter = 'all' | 'spot' | 'usdm'
export type AssetFilter = 'all' | NonNullable<BinanceMarketPairResponse['asset_class']>
export const matchesAsset = (item: BinanceMarketPairResponse, filter: AssetFilter) =>
  filter === 'all' || (item.asset_class ?? 'crypto') === filter
export type MarketSortField = 'price_change_pct' | 'quote_volume' | 'funding_rate_pct' | 'oi_change_24h_pct' | 'correlation' | 'beta'
export type SortDirection = 'desc' | 'asc'

export const changeThreshold = { min: 1, max: 30, defaultValue: 5 }
export const validChangeThreshold = (value: number) =>
  Number.isFinite(value) && value >= changeThreshold.min && value <= changeThreshold.max

export type MarketSort = {
  field: MarketSortField
  direction: SortDirection
}

export type BinanceInstrument = Pick<BinanceMarketPairResponse, 'market' | 'symbol'>
export type BinanceSpread = { spot: number; perpetual: number; percent: number; units: number }
export type BinanceMarketRow = BinanceMarketPairResponse & {
  alternate?: BinanceMarketPairResponse
  spread?: BinanceSpread
  oi_change_24h_pct?: number | null
  volumeUsdt?: number
  monitor?: BinanceBreakoutMonitorItemResponse
  scoreUnavailable?: boolean
  scoreEligible?: boolean
  unverified?: boolean
}

export type ChartDialogState = {
  open: boolean
  rawSymbol: string
  market: string
  selectionKey?: string
}

export const binanceChartPeriods = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'] as const
export type BinanceChartPeriod = typeof binanceChartPeriods[number]
export type BinanceChartSnapshot = {
  symbol: string
  market: string
  selectionKey?: string
  timeframe: BinanceChartPeriod
  detailsOpen: boolean
  query: string
  mode: MonitorMode
  marketFilter: MarketFilter
  assetFilter: AssetFilter
  minRisePct: number
  riseEnabled: boolean
  hideIlliquid: boolean
}

export type BinanceMarketSnapshot = {
  autoRefresh: boolean
  ranking: MarketSort | null
  chart: BinanceChartSnapshot | null
}

export const EMPTY_RESPONSE: BinanceBreakoutMonitorResponse = {
  exchange: 'binance',
  min_rise_pct: changeThreshold.defaultValue,
  quote_asset: 'USDT',
  updated_at: 0,
  summary: {
    monitored_count: 0,
    natural_count: 0,
    momentum_count: 0,
    focus_count: 0,
    advancing_count: 0,
    spot_count: 0,
    contract_count: 0,
  },
  items: [],
}

export const createDefaultSnapshot = (): BinanceMarketSnapshot => ({
  autoRefresh: true,
  ranking: null,
  chart: null,
})

export const contractOnly = (field: MarketSortField) => field === 'funding_rate_pct' || field === 'oi_change_24h_pct'

function normalizeSort(value: unknown): MarketSort | null {
  if (!isRecord(value)) return null
  const { field, direction } = value
  if (field !== 'price_change_pct' && field !== 'quote_volume' && field !== 'funding_rate_pct' && field !== 'oi_change_24h_pct'
    && field !== 'correlation' && field !== 'beta') return null
  return { field, direction: direction === 'asc' ? 'asc' : 'desc' }
}

function normalizeChart(value: unknown): BinanceChartSnapshot | null {
  if (!isRecord(value) || (value.market !== 'spot' && value.market !== 'usdm')) return null
  const symbol = readString(value.symbol, '').trim().toUpperCase()
  if (!/^[\p{L}\p{N}_-]+USDT$/u.test(symbol)) return null
  const threshold = readNumber(value.minRisePct, changeThreshold.defaultValue)
  const selectionKey = readString(value.selectionKey, '')
  return {
    symbol, market: value.market,
    selectionKey: /^(spot|usdm):[\p{L}\p{N}_-]+USDT$/u.test(selectionKey) ? selectionKey : undefined,
    timeframe: readEnum(value.timeframe, binanceChartPeriods, '5m'),
    detailsOpen: readBoolean(value.detailsOpen, false),
    query: readString(value.query, ''),
    mode: readEnum(value.mode, ['all', 'focus', 'natural', 'momentum'], 'all'),
    marketFilter: readEnum(value.marketFilter, ['all', 'spot', 'usdm'], 'all'),
    assetFilter: readEnum(value.assetFilter, ['all', 'crypto', 'tradfi'], 'crypto'),
    minRisePct: validChangeThreshold(threshold) ? threshold : changeThreshold.defaultValue,
    riseEnabled: readBoolean(value.riseEnabled, true),
    hideIlliquid: readBoolean(value.hideIlliquid, true),
  }
}

export const normalizeSnapshot = (
  value: unknown,
  fallback = createDefaultSnapshot(),
): BinanceMarketSnapshot => {
  const defaults = fallback
  if (!isRecord(value)) return defaults
  return {
    autoRefresh: readBoolean(value.autoRefresh, defaults.autoRefresh),
    // The old signed sort predates the combined gainers/losers ranking.
    ranking: normalizeSort(value.ranking),
    chart: normalizeChart(value.chart),
  }
}

export const formatScore = (value: number | null | undefined) => {
  if (value === null || value === undefined || Number.isNaN(value)) return '--'
  return `${Math.round(Number(value))}`
}

export const formatTime = (timestamp: number | null | undefined, locale?: string) => {
  if (!timestamp) return '--'
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(timestamp))
}

export const valueTone = (value: number | null | undefined, positiveIsGood = true) => {
  if (value === null || value === undefined || Number.isNaN(value)) return 'text-slate-500 dark:text-slate-400'
  const rising = positiveIsGood ? value >= 0 : value <= 0
  return rising ? 'text-[var(--ui-positiveInk)]' : 'text-[var(--ui-negativeInk)]'
}

export const verdictTone = (verdict: string | null | undefined) => {
  if (verdict === '优先关注') return 'bg-emerald-500/10 text-[var(--ui-positiveInk)] ring-emerald-500/20'
  if (verdict === '继续跟踪') return 'bg-amber-500/10 text-amber-800 ring-amber-500/20 dark:text-amber-300'
  return 'bg-stone-100 text-stone-600 ring-stone-300/70 dark:bg-slate-800 dark:text-slate-300 dark:ring-slate-600/40'
}

export const compareNullableNumber = (
  left: number | null | undefined,
  right: number | null | undefined,
  direction: SortDirection,
) => {
  const leftValue = left === null || left === undefined || Number.isNaN(left) ? null : Number(left)
  const rightValue = right === null || right === undefined || Number.isNaN(right) ? null : Number(right)
  if (leftValue === null && rightValue === null) return 0
  if (leftValue === null) return 1
  if (rightValue === null) return -1
  return direction === 'desc' ? rightValue - leftValue : leftValue - rightValue
}

export const sortDirectionIcon = (active: boolean, direction: SortDirection) => {
  if (!active) return '↕'
  return direction === 'desc' ? '↓' : '↑'
}

export const toItemKey = (
  item: { market: string; symbol: string } | null | undefined,
) => (item ? `${item.market}:${item.symbol}` : '')

// Use the same mapping as the scoring queue, including contracts like 1000PEPE.
export function marketAlternates(listings: BinanceMarketPairResponse[], contractBySpot?: Record<string, string>) {
  const contracts = new Map(listings.filter(item => item.market === 'usdm').map(item => [item.symbol, item]))
  const alternates = new Map<string, Pick<BinanceMarketRow, 'alternate' | 'spread'>>()
  for (const spot of listings) {
    if (spot.market !== 'spot') continue
    const mapped = contractBySpot?.[spot.symbol]
    if (!mapped && spot.asset_class === 'tradfi') continue
    const contract = contracts.get(mapped ?? spot.symbol)
    if (!contract || (spot.asset_class ?? 'crypto') !== (contract.asset_class ?? 'crypto')) continue
    const spread = spreadWarning(spot, contract)
    alternates.set(toItemKey(contract), { alternate: spot, spread })
    alternates.set(toItemKey(spot), { alternate: contract, spread })
  }
  return alternates
}

export const scoreSource = (item: BinanceMarketRow) =>
  item.market === 'spot' && item.alternate ? item.alternate : item

// Compare both charts' last trades from one snapshot, never the mark price.
function spreadWarning(spot: BinanceMarketPairResponse, contract: BinanceMarketPairResponse): BinanceSpread | undefined {
  if (spot.quote_asset !== contract.quote_asset) return
  const cash = spot.last_price, future = contract.last_price
  if (cash == null || future == null || !Number.isFinite(cash) || !Number.isFinite(future) || cash <= 0 || future <= 0) return

  // A mapped bStock has its own ticker. A bundled crypto contract quotes
  // several tokens, but identical tickers always represent the same unit.
  let units = 1
  if (spot.asset_class !== 'tradfi' && contract.symbol !== spot.symbol) {
    const bundle = /^(1000000|10000|1000|1M)([A-Z].*)$/.exec(contract.symbol)
    if (!bundle || bundle[2] !== spot.symbol) return
    units = bundle[1] === '1M' ? 1_000_000 : Number(bundle[1])
  }
  const perpetual = future / units
  // Avoid floating-point noise at the 2% and 5% boundaries.
  const percent = Number(((perpetual / cash - 1) * 100).toFixed(10))
  if (!Number.isFinite(percent) || Math.abs(percent) <= 2) return
  return { spot: cash, perpetual, percent, units }
}

export const displaySymbol = (value: string | null | undefined) => {
  const symbol = String(value || '').trim().toUpperCase()
  if (!symbol) return '--'
  return toBaseSymbol(symbol) || symbol
}

