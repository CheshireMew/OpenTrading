import type { ChartSymbol } from './api'
import { zeroCosts, validCosts, type ExecutionCosts } from '../paper/execution'
export * from '../paper/execution'

export const PAPER_COSTS_KEY = 'opentrading:paper-costs'
export const fundingMarket = (symbol?: ChartSymbol) => symbol?.id.startsWith('binance:usdm:') === true && !symbol.metadata?.is_delivery
export const bookMarket = (symbol?:ChartSymbol) => symbol?.exchange==='binance'&&['spot','usdm'].includes(symbol.market)
export function readCosts(symbol?: ChartSymbol): ExecutionCosts {
  if (!symbol) return zeroCosts()
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(PAPER_COSTS_KEY) ?? '{}')[symbol.id]
    if (validCosts(stored)&&(!stored.mode||bookMarket(symbol))) return { ...stored, funding: fundingMarket(symbol) && stored.funding }
  } catch { /* Use visible, editable simulation defaults. */ }
  if (fundingMarket(symbol)) return { maker: 0.0002, taker: 0.0005, funding: true }
  return symbol.market === 'spot' ? { maker: 0.001, taker: 0.001, funding: false } : zeroCosts()
}
export function writeCosts(symbol: ChartSymbol, value: ExecutionCosts) {
  if (!validCosts(value) || value.funding && !fundingMarket(symbol)||value.mode==='book'&&!bookMarket(symbol)) throw new Error('Invalid execution costs')
  let stored: Record<string, ExecutionCosts> = {}
  try { stored = JSON.parse(globalThis.localStorage.getItem(PAPER_COSTS_KEY) ?? '{}') } catch { /* Replace malformed settings only. */ }
  globalThis.localStorage.setItem(PAPER_COSTS_KEY, JSON.stringify({ ...stored, [symbol.id]: value }))
}
