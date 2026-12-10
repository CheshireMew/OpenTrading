import type { OHLCV } from '@luxalgo/vela'
import { marketOrder, nextMarketOrder } from './marketObservation'

type Series = { bars: OHLCV[]; start: number; indices: Map<number, number>; versions: Map<number, number>; observations: Map<number, number>; genesis: boolean }

// These are the latest bars actually received by this provider, including its
// forming candle. Keep them separate from Vela's closed-history/Pine cache.
export class MarketSeriesCache {
  private entries = new Map<string, Series>()
  private count = 0
  constructor(private maxBars = 32000, private maxEntries = 64) {}
  get version() { return marketOrder() }
  read(key: string, limit = Infinity): OHLCV[] {
    const entry = this.entries.get(key)
    if (!entry) return []
    this.entries.delete(key); this.entries.set(key, entry)
    return entry.bars.slice(Math.max(entry.start, entry.bars.length - limit))
  }
  get(key: string, time: number) {
    const entry = this.entries.get(key), index = entry?.indices.get(time)
    return index == null ? undefined : entry!.bars[index]
  }
  exhausted(key: string) { return this.entries.get(key)?.genesis === true }
  markExhausted(key: string) { const entry = this.entries.get(key); if (entry) entry.genesis = true }
  merge(key: string, bars: OHLCV[], version: number | ((bar: OHLCV) => number) = marketOrder(),
    observedAt?: number | ((bar: OHLCV) => number | undefined)) {
    let entry = this.entries.get(key)
    if (!entry) { entry = { bars: [], start: 0, indices: new Map(), versions: new Map(), observations: new Map(), genesis: false }; this.entries.set(key, entry) }
    const oldCount = entry.bars.length - entry.start
    const values = new Map(entry.bars.slice(entry.start).map(bar => [bar.time, bar]))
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
    entry.start = 0
    entry.indices = new Map(entry.bars.map((bar, index) => [bar.time, index]))
    this.count += entry.bars.length - oldCount
    this.trim(key, entry)
    return entry.bars.slice(entry.start)
  }
  private trim(key: string, entry: Series) {
    this.entries.delete(key); this.entries.set(key, entry)
    while (entry.bars.length - entry.start > this.maxBars) {
      const time = entry.bars[entry.start++]!.time
      entry.indices.delete(time); entry.versions.delete(time); entry.observations.delete(time)
      this.count--; entry.genesis = false
    }
    // Compact infrequently; single live updates never copy or sort the history.
    if (entry.start >= 4096) {
      entry.bars = entry.bars.slice(entry.start); entry.start = 0
      entry.indices = new Map(entry.bars.map((bar, index) => [bar.time, index]))
    }
    for (const [oldKey, old] of this.entries) {
      if (this.count <= this.maxBars && this.entries.size <= this.maxEntries) break
      if (oldKey === key) continue
      this.count -= old.bars.length - old.start; this.entries.delete(oldKey)
    }
  }
  publish(key: string, bar: OHLCV, observedAt?: number) {
    const version = nextMarketOrder()
    const entry = this.entries.get(key), index = entry?.indices.get(bar.time)
    if (!entry || index == null && bar.time <= (entry.bars[entry.bars.length - 1]?.time ?? -Infinity)) {
      this.merge(key, [bar], version, observedAt)
      return this.get(key, bar.time)
    }
    const previous = entry.observations.get(bar.time)
    if (previous != null && observedAt != null && previous > observedAt) return this.get(key, bar.time)
    const value = { ...bar }
    if (index != null) entry.bars[index] = value
    else { entry.indices.set(bar.time, entry.bars.length); entry.bars.push(value); this.count++ }
    entry.versions.set(bar.time, version)
    if (observedAt != null) entry.observations.set(bar.time, observedAt)
    this.trim(key, entry)
    return this.get(key, bar.time)
  }
  clear() { this.entries.clear(); this.count = 0 }
}
