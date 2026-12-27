import type { ChartBars, ChartSymbol } from '../chartWorkspace/generatedContracts'

export function continuousMarket(info: ChartSymbol) {
  return info.session === '24x7' && !['alpha', 'web3'].includes(info.market) && !info.metadata?.stock_token
}

export function incompletePage(page: ChartBars, allowListingBoundary = false) {
  if (page.replay_coverage?.complete === false) return true
  const history = page.symbol?.metadata?.history as { missing?: [number, number][] } | undefined
  const missing = history?.missing
  // A backward query can extend before a new listing. Never exempt a hole
  // between candles or beyond the latest confirmed candle.
  return !!missing?.some(range => !allowListingBoundary || !page.bars.length || range[1] > page.bars[0]!.time)
}

export function reusablePage(page: ChartBars) {
  if (incompletePage(page)) return false
  return !page.symbol || !continuousMarket(page.symbol) ||
    page.bars.every((bar, i) => !i || bar.time === page.bars[i - 1]!.closeTime)
}
