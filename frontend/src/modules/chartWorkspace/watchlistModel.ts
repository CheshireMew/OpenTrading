import type { ChartSymbol } from './api'

export type WatchColumn = 'price' | 'change' | 'change_pct' | 'market' | 'currency' | 'updated_at'
export type WatchGroup = { id: string; name: string }
export type WatchSort = { column: 'symbol' | WatchColumn; direction: 'asc' | 'desc' } | null
export const WATCH_COLUMNS: WatchColumn[] = ['price', 'change', 'change_pct', 'market', 'currency', 'updated_at']
export const WATCH_FLAGS = ['', '#e74c3c', '#e5a11a', '#17a46c', '#377fee', '#a76ce8']
export function watchlistSettings(data: Record<string, any> = {}) {
  const groups: WatchGroup[] = Array.isArray(data.groups) ? data.groups.filter((item: any) => item && typeof item.id === 'string' && item.id && typeof item.name === 'string' && item.name.trim()) : []
  const columns: WatchColumn[] = Array.isArray(data.columns) ? [...new Set<WatchColumn>(data.columns.filter((key: WatchColumn) => WATCH_COLUMNS.includes(key)))] : ['price', 'change', 'change_pct']
  const sort: WatchSort = data.sort && ['symbol', ...WATCH_COLUMNS].includes(data.sort.column) && ['asc', 'desc'].includes(data.sort.direction) ? data.sort : null
  const symbolGroups: Record<string, string> = Object.fromEntries(Object.entries(data.symbolGroups ?? {}).filter(([, id]) => groups.some(group => group.id === id))) as Record<string, string>
  const flags: Record<string, string> = Object.fromEntries(Object.entries(data.flags ?? {}).filter(([, color]) => WATCH_FLAGS.includes(String(color)))) as Record<string, string>
  return { groups, columns, sort, symbolGroups, flags }
}

// CSV-style quoting also preserves commas in named TradingView sections.
function tokens(text: string): string[] {
  const result: string[] = []; let field = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (char === '"') { if (quoted && text[i + 1] === '"') { field += '"'; i++ } else quoted = !quoted }
    else if (!quoted && [',', '\r', '\n'].includes(char)) { if (field.trim()) result.push(field.trim()); field = '' }
    else field += char
  }
  if (quoted) throw new Error('watchImportInvalid')
  if (field.trim()) result.push(field.trim())
  return result
}
export function resolveWatchSymbol(token: string, catalog: ChartSymbol[]): ChartSymbol | undefined {
  token = token.replace(/^(?:opentrading|heimdall):/i, '')
  const exact = catalog.find(symbol => symbol.id === token)
  if (exact) return exact
  // Keep the builder prefix when a saved contract is missing from the catalog.
  // Its trailing symbol can also be an unrelated stock ticker.
  const hyperliquid = /^hyperliquid:(.+)$/i.exec(token)
  if (hyperliquid) {
    const ticker = hyperliquid[1]!.toUpperCase()
    const matches = catalog.filter(item => item.exchange === 'hyperliquid' && (
      item.id.toUpperCase() === 'HYPERLIQUID:' + ticker ||
      item.symbol.toUpperCase() + (item.market === 'usdm' ? '.P' : '') === ticker
    ))
    return matches.length === 1 ? matches[0] : undefined
  }
  if(token.includes(':')||/\.(?:US|SH|SS|SZ|HK)$/i.test(token)){
    const aliases=catalog.filter(symbol=>['stock','etf'].includes(symbol.market)&&symbol.aliases?.some(alias=>alias.toUpperCase()===token.toUpperCase()))
    if(aliases.length===1)return aliases[0]
    if(aliases.length>1)return undefined
  }
  const code = token.toUpperCase(), parts = code.split(':')
  // A saved venue:market:symbol is not a ticker shorthand. A missing
  // contract must never silently become spot or switch exchanges.
  if (parts.length > 2) {
    if (['BINANCE', 'OKX'].includes(parts[0]!)) return catalog.find(item => item.id.toUpperCase() === code)
    return undefined
  }
  const exchange = parts.length === 2 ? parts[0] : undefined
  const perpetual = parts[parts.length - 1]!.endsWith('.P')
  const query = parts[parts.length - 1]!.replace(/\.P$/, '').replace(/[-/_]/g, '')
  let matches = catalog.filter(symbol => (!exchange || symbol.exchange.toUpperCase() === exchange)
    && [symbol.symbol, symbol.metadata?.display_symbol, ...(symbol.market === 'coinm' && perpetual ? [symbol.name] : [])]
      .some(value => typeof value === 'string' && value.toUpperCase().replace(/[-/_]/g, '') === query)
    && (perpetual ? ['usdm', 'coinm'].includes(symbol.market) && !symbol.metadata?.is_delivery
      : symbol.market !== 'usdm' || symbol.metadata?.is_delivery))
  if (matches.some(symbol => symbol.market === 'spot')) matches = matches.filter(symbol => symbol.market === 'spot')
  return matches.length === 1 ? matches[0] : undefined
}
export function importWatchlist(text: string, catalog: ChartSymbol[], fallbackName: string) {
  text = text.replace(/^\uFEFF/, '').trim()
  let name = fallbackName, imported: Record<string, any> | undefined, fields: string[]
  if (text.startsWith('{')) {
    const value = JSON.parse(text)
    if (value?.format !== 'opentrading-watchlist' || value.version !== 1 || typeof value.name !== 'string' || !Array.isArray(value.data?.symbols)) throw new Error('watchImportInvalid')
    name = value.name; imported = value.data; fields = imported!.symbols
  } else fields = tokens(text)
  const symbols: string[] = [], groups: WatchGroup[] = [], symbolGroups: Record<string, string> = {}, missing: string[] = []
  let group: WatchGroup | undefined
  for (const field of fields) {
    if (typeof field !== 'string') throw new Error('watchImportInvalid')
    if (field.startsWith('###')) {
      const title = field.slice(3).trim()
      if (!title) throw new Error('watchImportInvalid')
      group = groups.find(item => item.name === title)
      if (!group) { group = { id: crypto.randomUUID(), name: title }; groups.push(group) }
      continue
    }
    const info = resolveWatchSymbol(field, catalog)
    if (!info) { missing.push(field); continue }
    if (!symbols.includes(info.id)) { symbols.push(info.id); if (group) symbolGroups[info.id] = group.id }
  }
  if (missing.length) throw Object.assign(new Error('watchImportUnknown'), { symbols: missing })
  if (!symbols.length) throw new Error('watchImportEmpty')
  const settings = imported ? watchlistSettings(imported) : { groups, symbolGroups, flags: {}, columns: ['price','change','change_pct'], sort: null }
  return { name: name.trim() || fallbackName, data: { symbols, ...settings } }
}
export function watchlistText(data: Record<string, any>, catalog: ChartSymbol[]) {
  const settings = watchlistSettings(data), symbols = data.symbols as string[]
  const quote = (value: string) => /[",\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value
  const token = (id: string) => {
    const symbol = catalog.find(item => item.id === id)
    return symbol && symbol.exchange === 'binance' && ['spot','usdm','coinm'].includes(symbol.market)
      ? `BINANCE:${symbol.symbol}${symbol.market === 'usdm' && !symbol.metadata?.is_delivery ? '.P' : ''}` : id
  }
  const rows = symbols.filter(id => !settings.symbolGroups[id]).map(token)
  for (const group of settings.groups) rows.push('###' + group.name, ...symbols.filter(id => settings.symbolGroups[id] === group.id).map(token))
  return rows.map(quote).join(',')
}
