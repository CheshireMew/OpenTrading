import type { OHLCV } from '@luxalgo/vela'
import { marketOrder, nextMarketOrder } from './marketObservation'

type Series = { bars: OHLCV[]; versions: Map<number, number>; observations: Map<number, number>; genesis: boolean }

// These are the latest bars actually received by this provider, including its
// forming candle. Keep them separate from Vela's closed-history/Pine cache.
export class MarketSeriesCache {
  private entries = new Map<string, Series>()
  constructor(private maxBars = 32000, private maxEntries = 64) {}
  get version() { return marketOrder() }
  read(key: string, limit = Infinity): OHLCV[] {
    const entry = this.entries.get(key)
    if (!entry) return []
    this.entries.delete(key); this.entries.set(key, entry)
    return entry.bars.slice(-limit)
  }
  exhausted(key: string) { return this.entries.get(key)?.genesis === true }
  markExhausted(key: string) { const entry = this.entries.get(key); if (entry) entry.genesis = true }
  merge(key: string, bars: OHLCV[], version: number | ((bar: OHLCV) => number) = marketOrder(),
    observedAt?: number | ((bar: OHLCV) => number | undefined)) {
    let entry = this.entries.get(key)
    if (!entry) { entry = { bars: [], versions: new Map(), observations: new Map(), genesis: false }; this.entries.set(key, entry) }
    const values = new Map(entry.bars.map(bar => [bar.time, bar]))
    for (const bar of bars) {
      const order = typeof version === 'function' ? version(bar) : version
      const observed = typeof observedAt === 'function' ? observedAt(bar) : observedAt
      const previous = entry.observations.get(bar.time)
      if (previous != null && observed != null ? previous > observed || previous === observed && (entry.versions.get(bar.time) ?? 0) > order
        : (entry.versions.get(bar.time) ?? 0) > order) continue
      values.set(bar.time, { ...bar })
      entry.versions.set(bar.time, order)
      if (observed != null) entry.observations.set(bar.time, observed)
    }
    entry.bars = [...values.values()].sort((a, b) => a.time - b.time)
    this.entries.delete(key); this.entries.set(key, entry)
    if (entry.bars.length > this.maxBars) {
      entry.bars = entry.bars.slice(-this.maxBars); entry.genesis = false
      const oldest = entry.bars[0]!.time
      for (const time of entry.versions.keys()) if (time < oldest) { entry.versions.delete(time); entry.observations.delete(time) }
    }
    let count = [...this.entries.values()].reduce((sum, value) => sum + value.bars.length, 0)
    for (const [oldKey, old] of this.entries) {
      if (count <= this.maxBars && this.entries.size <= this.maxEntries) break
      if (oldKey === key) continue
      count -= old.bars.length; this.entries.delete(oldKey)
    }
    return entry.bars
  }
  publish(key: string, bar: OHLCV, observedAt?: number) {
    const version = nextMarketOrder()
    this.merge(key, [bar], version, observedAt)
  }
  clear() { this.entries.clear() }
}
