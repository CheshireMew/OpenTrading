import { type Ref } from 'vue'
import type { DataProvider, BarRange, OHLCV } from '@luxalgo/vela'
import { chartApi, type ChartBar, type ChartSymbol } from './api'
import { fromVela, velaSymbol, timeframes } from './marketIdentity'
import { catalogSymbolIcon } from './symbolIcons'

export function replayProvider(state: {
  symbols: Ref<ChartSymbol[]>
  symbol: Ref<ChartSymbol | undefined>
  timeframe: Ref<string>
  now: Ref<number>
  listeners: Set<(bar: OHLCV) => void>
  history: ChartBar[]
  readonly generation: number
  readonly viewEpoch: number
  readonly disposed: boolean
  readonly signal: AbortSignal
}) {
  const { symbol, timeframe, now, listeners } = state
  const provider: DataProvider = {
    resolveSymbolIcon: descriptor => catalogSymbolIcon(state.symbols.value, descriptor.ticker),
    listSymbols: async () => state.symbols.value.map(s => ({ ticker: s.id, description: s.name })),
    getSymbolInfo: async ticker => {
      const info = state.symbols.value.find(s => s.id === fromVela(ticker)) ?? symbol.value!
      return { ...info.metadata, ticker: info.symbol, tickerid: velaSymbol(info.id), currency: info.currency,
        timezone: info.timezone, session: info.session }
    },
    getBars: async (_ticker: string, _tf: string, range: BarRange) => {
      const epoch = state.generation, view = state.viewEpoch
      const tf = timeframes[_tf] ?? _tf
      if (fromVela(_ticker) !== symbol.value!.id || tf !== timeframe.value) {
        const query: Record<string, string | number> = { symbol: fromVela(_ticker), timeframe: tf,
          end: Math.min(range.to ?? now.value, now.value), limit: Math.min(range.limit ?? 1000, 1000) }
        if (range.from !== undefined) query.start = range.from
        const result = await chartApi.replayBars(query, state.signal)
        return epoch === state.generation && view === state.viewEpoch ? result.bars.filter(b => b.closeTime <= now.value) : []
      }
      if (range.to !== undefined && state.history.length && range.to <= state.history[0]!.time) {
        const result = await chartApi.replayBars({ symbol: symbol.value!.id, timeframe: timeframe.value,
          end: Math.min(range.to + 1, now.value), limit: Math.min(range.limit ?? 1000, 1000) }, state.signal)
        if (epoch !== state.generation || view !== state.viewEpoch) return []
        state.history = [...new Map([...result.bars, ...state.history].map(b => [b.time, b])).values()].sort((a, b) => a.time - b.time)
      }
      const rows = state.history.filter(b => (range.from === undefined || b.time >= range.from) && (range.to === undefined || b.time <= range.to))
      return range.limit ? rows.slice(-range.limit) : rows
    },
    getBarsProgressive: async (ticker, value, range, onBatch, opts) => {
      const epoch = state.generation, view = state.viewEpoch, tf = timeframes[value] ?? value
      if (fromVela(ticker) !== symbol.value!.id || tf !== timeframe.value || range.from !== undefined || range.to !== undefined)
        return provider.getBars(ticker, value, range)
      const signal = opts?.signal ?? state.signal
      const current = () => epoch === state.generation && view === state.viewEpoch && !state.disposed && !signal.aborted
      const limit = range.limit ?? 1000
      if (state.history.length && current()) onBatch(state.history.slice(-limit))
      while (current() && state.history.length > 0 && state.history.length < limit) {
        const oldest = state.history[0]!.time
        const result = await chartApi.replayBars({ symbol: symbol.value!.id, timeframe: tf, end: oldest,
          limit: Math.min(1000, limit - state.history.length) }, signal)
        if (!current()) return []
        const older = result.bars.filter(bar => bar.closed && bar.closeTime <= oldest && bar.time < oldest)
        if (!older.length) break
        state.history = [...new Map([...older, ...state.history].map(bar => [bar.time, bar])).values()].sort((a,b) => a.time-b.time)
        onBatch(state.history.slice(-limit))
      }
      return current() ? state.history.slice(-limit) : []
    },
    subscribe: (_ticker, _tf, cb) => { listeners.add(cb); return () => { listeners.delete(cb) } },
  }
  return provider
}
