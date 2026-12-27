import type { OHLCV } from '@luxalgo/vela'
import { chartApi } from './api'
import { TickSeries } from './tickSeries'
import { MarketSeriesCache } from './marketSeriesCache'

export type ProviderStatus = (symbol: string, status: string, error?: string, timeframe?: string) => void

export type HistoryRepair = {
  abort: AbortController
  bars: Map<number, OHLCV>
  failures: number
  timer?: ReturnType<typeof setTimeout>
}

// Live observations and history share one ordering clock per provider.
export class ProviderSeries {
  constructor(readonly status: ProviderStatus) {}
  statuses = new Map<string,{status:string;error?:string}>()
  closed = false
  readonly callbacks = new Map<string,Set<(bar:OHLCV)=>void>>()
  readonly lastBars = new Map<string, number>()
  readonly lastCloses = new Map<string, number>()
  readonly historyErrors = new Set<string>()
  readonly series = new MarketSeriesCache()
  readonly repairs = new Map<string, HistoryRepair>()
  readonly ticks = new TickSeries(
    (query, signal) => chartApi.tickBars(query, signal),
    (key, bar) => this.emitBar(key, bar),
    (key, cause) => this.historyFailed(key, cause),
    key => this.historyRecovered(key, 'live'),
  )
  readonly barOrders = new WeakMap<OHLCV, number>()
  readonly barObservations = new WeakMap<OHLCV, number>()
  readonly orderOf = (bar: OHLCV) => this.barOrders.get(bar) ?? 0
  readonly observationOf = (bar: OHLCV) => this.barObservations.get(bar)

  emitBar(key: string, bar: OHLCV) {
    this.rememberBar(key, bar)
    for (const callback of this.callbacks.get(key) ?? []) {
      try { callback(bar) } catch (error) { console.error('Chart bar consumer failed', error) }
    }
  }

  historyFailed(key: string, cause: unknown) {
    this.historyErrors.add(key)
    const [symbol, tf] = JSON.parse(key)
    this.status(symbol, 'error', String(cause), tf)
  }

  historyRecovered(key: string, fallback: 'connecting' | 'live' = 'connecting') {
    const hadError = this.historyErrors.delete(key)
    if (!hadError && fallback !== 'live') return
    const [symbol, tf] = JSON.parse(key)
    const connection = this.statuses.get(key)
    this.status(symbol, connection?.status ?? fallback, connection?.error, tf)
  }

  rememberBar(key: string, bar: OHLCV) {
    this.lastBars.set(key, Math.max(this.lastBars.get(key) ?? 0, bar.time))
    const closeTime = (bar as OHLCV & { closeTime?: number }).closeTime
    if (typeof closeTime === 'number' && Number.isFinite(closeTime))
      this.lastCloses.set(key, Math.max(this.lastCloses.get(key) ?? 0, closeTime))
  }

  destroy() {
    this.closed = true
    this.ticks.destroy()
    this.callbacks.clear()
    this.lastBars.clear()
    this.lastCloses.clear()
    this.historyErrors.clear()
    this.series.clear()
  }
}
