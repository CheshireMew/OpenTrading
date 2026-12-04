import { chartApi } from './api'
import type { ChartSymbol } from './api'
import { fundingMarket, type FundingRate } from './executionCosts'

/** Read every page. A failed page never becomes a zero-cost settlement. */
export async function loadFundingHistory(symbol: ChartSymbol, start: number, end: number, signal?: AbortSignal): Promise<FundingRate[]> {
  if (!fundingMarket(symbol) || start > end) return []
  const rows = new Map<number, FundingRate>()
  let cursor = Math.max(0, Math.floor(start))
  while (cursor <= end) {
    const page = await chartApi.funding(symbol.id, cursor, end, signal)
    for (const row of page.items) {
      if (![row.time, row.rate, row.markPrice].every(Number.isFinite) || row.markPrice <= 0 || row.time < cursor || row.time > end)
        throw new Error('Invalid funding history')
      rows.set(row.time, row)
    }
    if (page.next_start == null) break
    if (page.next_start <= cursor) throw new Error('Funding history did not advance')
    cursor = page.next_start
  }
  return [...rows.values()].sort((a, b) => a.time - b.time)
}
