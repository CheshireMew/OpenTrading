import type { ChartBars, ChartMinuteHistory } from '../chartWorkspace/generatedContracts'
import { createBarRequests } from './barRequests'
import { minuteBars } from './minutePage.mjs'
import { request } from '@/api/workspaceRequest'

export function marketPage<T>(path: string, query: Record<string, unknown>, signal?: AbortSignal) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value))
  }
  return request<T>(path + '?' + params, { signal }, 120_000, ['/bars', '/replay/bars', '/minute-history'].includes(path))
}

function barPages(path: string, historical = false) {
  return createBarRequests((query, signal) => marketPage<ChartBars>(path, query, signal), { historical })
}
const marketBars = barPages('/bars')
const replayBars = barPages('/replay/bars', true)
const minutePages = createBarRequests(async (query, signal) => {
  const page = await marketPage<ChartMinuteHistory>('/minute-history', query, signal)
  const { symbol } = page
  const bars = minuteBars(page, String(query.symbol), Number(query.start), Number(query.end))
  return { symbol, bars, timeframe: '1m', source: symbol.exchange }
}, {
  historical: true,
  // Share an in-flight page, but allow a reconnect to repair a partial page
  // immediately rather than keeping a hole for the full history cache TTL.
  cacheable: (query, result) => result.bars.length === (Number(query.end) - Number(query.start)) / 60_000,
})

export const historyApi = {
  bars: marketBars.load,
  cachedBars: marketBars.peek,
  replayBars: replayBars.load,
  minuteHistory: minutePages.load,
}

// Start the first page while the chart module is loading. The same response
// supplies both the symbol descriptor and candles to the live provider.
export function startChartPreview(symbol: string, timeframe: string, limit: number, signal: AbortSignal) {
  const query = { symbol, timeframe, limit }
  const cached = historyApi.cachedBars(query)
  let pending: Promise<ChartBars> | undefined
  const load = () => pending ??= historyApi.bars({ ...query, end: Date.now() }, signal).then(page => {
    if (page.symbol.id !== symbol || page.timeframe !== timeframe) throw new Error('Unexpected chart market')
    return page
  }).catch(error => {
    pending = undefined
    throw error
  })
  void load().catch(() => {}) // The chart handles errors and can retry the same selection.
  return { ...query, cached, load }
}

export type ChartPreview = ReturnType<typeof startChartPreview>
