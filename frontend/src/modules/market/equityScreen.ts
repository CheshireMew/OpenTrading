import type {
  EquityCatalogItemResponse, EquityCatalogResponse, EquityFinancialResponse,
  EquityScreenRowResponse, EquityTokenResponse, GetEquityScreenQueryParams,
} from './contracts'

export const timeframes = ['5m', '15m', '1h', '4h', '1d'] as const
export type Frame = NonNullable<GetEquityScreenQueryParams['timeframe']>
export const stepMs: Record<Frame, number> = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 }
export const technical = ['price', 'change', 'rvol', 'atr', 'atr_pct', 'sma20', 'sma60', 'sma120', 'vs20', 'vs60', 'vs120'] as const
export const financial = ['pe', 'pb', 'roe', 'gross_margin', 'liabilities_pct', 'current_ratio'] as const
export const metrics = [...technical, ...financial] as const
export type Metric = typeof metrics[number]
export type Column = Metric | 'ticker' | 'venue' | 'trend' | 'time' | 'period' | 'pine'
export const views: Record<'overview' | 'trend' | 'financial', Column[]> = {
  overview: ['price', 'change', 'rvol', 'atr', 'atr_pct', 'trend', 'time'],
  trend: ['price', 'sma20', 'sma60', 'sma120', 'vs20', 'vs60', 'vs120', 'trend'],
  financial: ['price', ...financial, 'period'],
}
export const trends = ['bull', 'bear', 'mixed'] as const
export const operators = ['>=', '>', '<=', '<', '='] as const
export type Operator = typeof operators[number]
export interface Filter { metric: Metric; operator: Operator; value: number }
export type ScreenSelection = {
  frame: Frame
  source: 'all' | EquityTokenResponse['source_id']
  type: 'all' | 'stock' | 'etf'
  trend: 'all' | typeof trends[number]
  rules: Filter[]
}
export function defaultSelection(): ScreenSelection {
  return { frame: '15m', source: 'all', type: 'all', trend: 'all', rules: [] }
}

export function validSelection(value: unknown): value is ScreenSelection {
  const s = value as ScreenSelection
  return !!s && timeframes.includes(s.frame) && ['all', 'binance_bstocks', 'binance_alpha'].includes(s.source)
    && ['all', 'stock', 'etf'].includes(s.type) && ['all', ...trends].includes(s.trend)
    && Array.isArray(s.rules) && s.rules.every(rule => rule && metrics.includes(rule.metric)
      && operators.includes(rule.operator) && Number.isFinite(rule.value))
}

export function compare(value: number | undefined | null, operator: Operator, threshold: number) {
  if (value == null || !Number.isFinite(value) || !Number.isFinite(threshold)) return false
  switch (operator) {
    case '>=': return value >= threshold
    case '<=': return value <= threshold
    case '>': return value > threshold
    case '<': return value < threshold
    case '=': return value === threshold
  }
}

export type Product = EquityTokenResponse & { company: EquityCatalogItemResponse }
export function productsOf(catalog: EquityCatalogResponse | null): Product[] {
  const items = new Map(catalog?.items.map(item => [item.ticker, item]))
  return (catalog?.tokens ?? []).flatMap(token => {
    const company = items.get(token.ticker)
    return company ? [{ ...token, company }] : []
  })
}

export interface ScreenRow extends Product {
  quote?: EquityScreenRowResponse
  report?: EquityFinancialResponse
  values: Partial<Record<Metric, number | null>>
  trend?: typeof trends[number]
}
export function screenRow(product: Product, quote?: EquityScreenRowResponse, report?: EquityFinancialResponse): ScreenRow {
  const row: ScreenRow = { ...product, quote, report, values: {} }
  const values = row.values
  if (quote?.status === 'ok' || quote?.status === 'stale') {
    const { price, change, rvol, atr, atr_pct, sma20, sma60, sma120 } = quote
    Object.assign(values, { price, change, rvol, atr, atr_pct, sma20, sma60, sma120 })
    for (const period of [20, 60, 120] as const) {
      const ma = quote[`sma${period}`]
      if (price && ma) values[`vs${period}`] = (price - ma) * 100 / ma
    }
    if (sma20 && sma60 && sma120) {
      row.trend = sma20 > sma60 && sma60 > sma120 ? 'bull' : sma20 < sma60 && sma60 < sma120 ? 'bear' : 'mixed'
    }
  }
  if (product.company.asset_type === 'stock' && report?.status === 'ok') {
    const { roe, gross_margin, liabilities_pct, current_ratio, earnings_per_share, book_per_share } = report
    Object.assign(values, { roe, gross_margin, liabilities_pct, current_ratio })
    if (values.price && product.shares_per_token && product.shares_per_token > 0) {
      const perShare = values.price / product.shares_per_token
      if (earnings_per_share && earnings_per_share > 0) values.pe = perShare / earnings_per_share
      if (book_per_share && book_per_share > 0) values.pb = perShare / book_per_share
    }
  }
  return row
}

export function hasReportFilter(s: ScreenSelection) {
  return s.rules.some(rule => financial.some(key => key === rule.metric))
}
export function matches(row: ScreenRow, s: ScreenSelection, technicalOnly = false) {
  if (s.trend !== 'all' && row.trend !== s.trend) return false
  return s.rules.every(rule =>
    (technicalOnly && financial.some(key => key === rule.metric)) || compare(row.values[rule.metric], rule.operator, rule.value))
}

export function sortRows(rows: ScreenRow[], key: Column, ascending: boolean, pine: (row: ScreenRow) => number | null) {
  const field = (r: ScreenRow) => {
    switch (key) {
      case 'ticker': return r.ticker
      case 'venue': return r.source_id
      case 'time': return r.quote?.close_time
      case 'trend': return r.trend ? trends.indexOf(r.trend) : null
      case 'period': return r.report?.period_end
      case 'pine': return pine(r)
      default: return r.values[key]
    }
  }
  return rows.slice().sort((a, b) => {
    const x = field(a), y = field(b)
    if (x == null && y != null) return 1
    if (y == null && x != null) return -1
    const order = x == null || y == null ? 0 : x < y ? -1 : x > y ? 1 : 0
    return (ascending ? order : -order) || a.ticker.localeCompare(b.ticker) || a.chart_id.localeCompare(b.chart_id)
  })
}

const pct = new Set<Column>(['change', 'vs20', 'vs60', 'vs120', 'atr_pct', 'roe', 'gross_margin', 'liabilities_pct'])
const normal = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const precise = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 5 })
export function metricText(key: Column, value?: number | null): string {
  if (value == null || !Number.isFinite(value)) return '—'
  const absolute = Math.abs(value)
  const n = absolute !== 0 && absolute < 0.01 ? Number(value.toPrecision(3)).toString()
    : (key === 'pine' || key === 'atr' ? precise : normal).format(value)
  const plus = (key === 'change' || key.startsWith('vs')) && value > 0 ? '+' : ''
  return plus + n + (pct.has(key) ? '%' : key === 'rvol' ? '×' : '')
}
