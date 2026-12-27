import type { ChartSymbol } from './api'
import { symbolSearchCodes, symbolSearchRank } from '../../utils/symbolSearch'

export const marketLabelKey = (market?: ChartSymbol['market'], delivery = false) => delivery ? 'delivery' : ({
  spot: 'spot', usdm: 'perpetual', coinm: 'coinmPerpetual', alpha: 'alpha', web3: 'web3', index: 'index', fx: 'fx', commodity: 'commodity', stock:'stock',etf:'etf',
})[market ?? 'spot']

export const marketSymbolType = (market: ChartSymbol['market']) => ({
  spot: 'crypto', usdm: 'futures', coinm: 'futures', alpha: 'crypto', web3: 'crypto', index: 'index', fx: 'forex', commodity: 'futures', stock:'stock',etf:'fund',
})[market]

export function matchesSymbolMarket(symbol: ChartSymbol, filter: string): boolean {
  if (filter === 'all') return true
  if (filter === 'hyperliquid') return symbol.exchange === 'hyperliquid'
  if (filter === 'delivery') return symbol.metadata?.is_delivery === true
  if (filter === 'usdm') return (symbol.market === 'usdm' || symbol.market === 'coinm') && !symbol.metadata?.is_delivery
  return symbol.market === filter
}

export function chartSymbolSearchRank(symbol: ChartSymbol, query: string, marketLabel = ''): number | undefined {
  if (isOnchainAddressQuery(query)) {
    const parts = query.trim().split(':')
    const address = parts[parts.length - 1]!
    const contract = symbol.metadata?.contract_address ?? (symbol.market === 'web3' ? symbol.symbol : undefined)
    const platform = symbol.metadata?.platform ?? (symbol.market === 'web3' ? symbol.exchange : undefined)
    if (typeof contract !== 'string' || (parts.length === 2 && parts[0]!.toLowerCase() !== platform)) return undefined
    const matches = platform === 'solana' || symbol.metadata?.chain_id === 'CT_501'
      ? contract === address : contract.toLowerCase() === address.toLowerCase()
    return matches ? 0 : undefined
  }
  if (symbol.id.toLowerCase() === query.trim().toLowerCase()) return 0
  if (/^hyperliquid:/i.test(query.trim())) {
    if (symbol.exchange !== 'hyperliquid') return undefined
    query = query.trim().slice('hyperliquid:'.length)
  }
  const qualified = /^([^:\s]+):([^:\s]+)$/.exec(query.trim())
  if (qualified && ['binance', 'okx'].includes(qualified[1]!.toLowerCase())) {
    if (symbol.exchange.toLowerCase() !== qualified[1]!.toLowerCase()) return undefined
    const ticker = qualified[2]!.toUpperCase()
    if (ticker.endsWith('.P')) {
      if (!matchesSymbolMarket(symbol, 'usdm')) return undefined
    } else if (symbol.market !== 'spot' && symbol.symbol.toUpperCase() !== ticker) return undefined
    else if (symbol.market === 'usdm' && !symbol.metadata?.is_delivery) return undefined
  }
  const strings = (...values: unknown[]) => values.filter((value): value is string => typeof value === 'string')
  const codes = [...symbolSearchCodes(symbol.symbol, symbol.name), ...strings(symbol.metadata?.basecurrency, symbol.metadata?.display_symbol)]
  if (symbol.exchange === 'hyperliquid' && symbol.market === 'usdm') codes.push(symbol.name + '.P')
  if (symbol.market === 'spot' || symbol.market === 'coinm' || symbol.metadata?.is_delivery || symbol.market === 'alpha')
    codes.push(`${symbol.exchange}:${symbol.symbol}`)
  if (matchesSymbolMarket(symbol, 'usdm')) {
    const ticker = symbol.market === 'coinm' ? symbol.symbol.replace(/_PERP$/, '') : symbol.symbol
    codes.push(`${ticker}.P`, `${symbol.exchange}:${ticker}.P`)
  }
  return symbolSearchRank(query, {
    codes,
    names: [symbol.name, ...strings(symbol.metadata?.name_zh, symbol.metadata?.name_en, symbol.metadata?.asset_name)],
    aliases: symbol.aliases,
    context: [symbol.id, symbol.exchange, symbol.market, marketLabel],
  })
}

export function matchesChartSymbol(symbol: ChartSymbol, query: string): boolean {
  return chartSymbolSearchRank(symbol, query) !== undefined
}

const marketOrder: ChartSymbol['market'][] = ['spot', 'usdm', 'coinm', 'stock', 'etf', 'alpha', 'web3', 'index', 'fx', 'commodity']

export function searchChartSymbols(
  symbols: readonly ChartSymbol[], query: string,
  marketLabel: (symbol: ChartSymbol) => string = () => '', remote: readonly ChartSymbol[] = [],
): ChartSymbol[] {
  const merged = [...new Map([...symbols, ...remote].map(symbol => [symbol.id, symbol])).values()]
  if (!query.trim()) return merged
  const remoteIds = new Set(remote.map(symbol => symbol.id))
  const addressQuery = isOnchainAddressQuery(query)
  return merged.map(symbol => ({ symbol, rank: chartSymbolSearchRank(symbol, query, marketLabel(symbol))
      ?? (!addressQuery && remoteIds.has(symbol.id) ? 9 : undefined) }))
    .filter((entry): entry is { symbol: ChartSymbol; rank: number } => entry.rank !== undefined)
    .sort((left, right) => left.rank - right.rank
      || marketOrder.indexOf(left.symbol.market) - marketOrder.indexOf(right.symbol.market)
      || Number(right.symbol.currency === 'USDT') - Number(left.symbol.currency === 'USDT')
      || left.symbol.name.localeCompare(right.symbol.name)
      || left.symbol.id.localeCompare(right.symbol.id))
    .map(entry => entry.symbol)
}

export function isOnchainAddressQuery(query: string): boolean {
  const parts = query.trim().split(':')
  if (parts.length > 2 || (parts.length === 2 && !['ethereum', 'bsc', 'base', 'solana'].includes(parts[0]!.toLowerCase()))) return false
  const address = parts[parts.length - 1]!
  return /^0x[0-9a-fA-F]{40}$/.test(address) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)
}
