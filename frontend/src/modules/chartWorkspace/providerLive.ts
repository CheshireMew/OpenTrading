import type { OHLCV } from '@luxalgo/vela'
import { sharedMarketStream, type MarketBarMessage, type MarketStatusMessage } from './marketStream'
import { freshObservation } from './quoteFreshness'
import { continuousMarket } from '../chartData/barCoverage'
import { fromVela, timeframes } from './marketIdentity'
import { cw } from './locale'
import { nextMarketOrder } from './marketObservation'
import { isTickPeriod } from './tickSeries'
import type { ProviderSeries, HistoryRepair } from './providerSeries'
import type { ProviderCatalog } from './providerCatalog'
import type { ProviderHistory } from './providerHistory'

export type LiveQuote = { price: number; observedAt: number }
export class ProviderLive {
  private subscriptions=new Map<string,()=>void>()
  private paused = false
  private quoteCallbacks = new Map<string,Set<(quote:LiveQuote)=>void>>()
  private latestQuotes = new Map<string, LiveQuote>()

  constructor(
    private directory: ProviderCatalog,
    private state: ProviderSeries,
    private history: ProviderHistory,
    private onQuote?: (symbol: string, quote: LiveQuote) => void,
  ) {}

  subscribe(ticker:string,timeframe:string,onBar:(bar:OHLCV)=>void) {
    const symbol = fromVela(ticker), tf=timeframes[timeframe]??timeframe
    const key=JSON.stringify([symbol,tf])
    let listeners=this.state.callbacks.get(key)
    if (!listeners) { listeners=new Set();this.state.callbacks.set(key,listeners) }
    listeners.add(onBar)
    this.syncSubscription(key)
    return ()=>{
      listeners!.delete(onBar)
      if (!listeners!.size) { this.state.callbacks.delete(key);this.cancelRepair(key) }
      this.syncSubscription(key)
    }
  }
  subscribeQuotes(ticker:string,timeframe:string,onQuote:(quote:LiveQuote)=>void) {
    const key=JSON.stringify([fromVela(ticker),timeframes[timeframe]??timeframe])
    let listeners=this.quoteCallbacks.get(key)
    if(!listeners){listeners=new Set();this.quoteCallbacks.set(key,listeners)}
    listeners.add(onQuote)
    this.syncSubscription(key)
    return ()=>{listeners!.delete(onQuote);if(!listeners!.size)this.quoteCallbacks.delete(key);this.syncSubscription(key)}
  }
  latestQuote(ticker: string): LiveQuote | undefined {
    const quote = this.latestQuotes.get(fromVela(ticker))
    return quote && freshObservation(quote.observedAt) ? { ...quote } : undefined
  }
  private syncSubscription(key: string) {
    const wanted = this.quoteCallbacks.has(key) || !this.paused && this.state.callbacks.has(key)
    const [symbol, tf] = JSON.parse(key)
    if (wanted && !this.subscriptions.has(key)) {
      this.subscriptions.set(key, sharedMarketStream.subscribe(symbol, tf, {
        bar: message => this.receiveBar(key, message),
        status: message => this.receiveStatus(key, message),
        reset: () => this.beginRepair(key),
      }))
    } else if (!wanted && this.subscriptions.has(key)) {
      this.subscriptions.get(key)!()
      this.subscriptions.delete(key)
    }
  }
  private cancelRepair(key: string) {
    this.state.ticks.cancel(key)
    const repair = this.state.repairs.get(key)
    if (repair) { clearTimeout(repair.timer);repair.abort.abort();this.state.repairs.delete(key) }
  }
  refresh(ticker: string, timeframe: string) {
    if (!this.state.closed && !this.paused) sharedMarketStream.refresh(fromVela(ticker), timeframes[timeframe] ?? timeframe)
  }
  private publish(key: string, bar: OHLCV, historical = false) {
    this.history.invalidate(key, bar.time)
    if (historical) {
      this.state.series.merge(key, [bar], this.state.orderOf, this.state.observationOf)
      bar = this.state.series.get(key, bar.time) ?? bar
    } else {
      bar = this.state.series.publish(key, bar, this.state.observationOf(bar)) ?? bar
    }
    this.state.emitBar(key, bar)
  }
  private beginRepair(key: string) {
    if (this.state.closed || this.paused || !this.state.callbacks.has(key) || !this.state.lastBars.has(key) || this.state.repairs.has(key)) return
    if(isTickPeriod(JSON.parse(key)[1])){this.state.ticks.repair(key);return}
    const repair = { abort: new AbortController(), bars: new Map<number, OHLCV>(), failures: 0 }
    this.state.repairs.set(key, repair)
    void this.repairHistory(key, repair)
  }
  private async repairHistory(key: string, repair: HistoryRepair) {
    const current = () => !this.state.closed && !this.paused && this.state.repairs.get(key) === repair && this.state.callbacks.has(key)
    const [symbol, tf] = JSON.parse(key)
    try {
      const info = await this.directory.resolve(symbol)
      // Include the last displayed candle again: it may have closed while the
      // page was hidden. Commit completed pages so a long outage uses bounded
      // temporary memory and a later failure resumes from verified progress.
      let cursor = this.state.lastBars.get(key)!
      const end = Date.now()
      while (current() && cursor <= end) {
        const bars = await this.history.load(info, tf, { from: cursor, to: end, limit: 1000 }, repair.abort.signal)
        if (!current()) return
        // Validate the entire interval before moving either cursor. A live
        // replacement for the final bar cannot prove the middle was received.
        if (continuousMarket(info)) {
          let expected = this.state.lastCloses.get(key)
          for (const row of bars) {
            if (expected !== undefined && row.time > expected) throw new Error(cw('loadFailed'))
            const close = (row as OHLCV & { closeTime?: number }).closeTime
            if (close !== undefined) expected = Math.max(expected ?? 0, close)
          }
        }
        for (const bar of bars) {
          if (!current()) return
          const live = repair.bars.get(bar.time)
          this.publish(key, live ?? bar, !live)
          repair.bars.delete(bar.time)
        }
        if (bars.length < 1000) break
        const last = bars[bars.length - 1]!
        const next = (last as OHLCV & { closeTime?: number }).closeTime ?? last.time + 1
        if (next <= cursor) throw new Error(cw('loadFailed'))
        cursor = next
      }
      // Historical bars never reach quote listeners or execute live orders.
      for (const bar of [...repair.bars.values()].sort((left, right) => left.time - right.time)) {
        if (!current()) return
        if (bar.time < (this.state.lastBars.get(key) ?? 0)) continue
        const expected = this.state.lastCloses.get(key)
        if (continuousMarket(info) && expected !== undefined && bar.time > expected) throw new Error(cw('loadFailed'))
        this.publish(key, bar)
      }
      if (continuousMarket(info) && (this.state.lastCloses.get(key) ?? end) < end) throw new Error(cw('loadFailed'))
      this.state.repairs.delete(key)
      this.state.historyRecovered(key)
    } catch (cause) {
      if (!current()) return
      this.state.historyFailed(key, cause)
      repair.failures++
      repair.timer = setTimeout(() => void this.repairHistory(key, repair), Math.min(30_000, 1500 * 2 ** Math.min(repair.failures, 4)))
    }
  }
  setPaused(paused: boolean) {
    if (this.state.closed || this.paused === paused) return
    this.paused = paused
    if(paused)this.state.ticks.pause()
    if (paused) for (const key of this.state.repairs.keys()) this.cancelRepair(key)
    for (const key of new Set([...this.state.callbacks.keys(), ...this.quoteCallbacks.keys()])) {
      if (!paused) this.beginRepair(key)
      this.syncSubscription(key)
    }
  }
  private receiveBar(key: string, data: MarketBarMessage) {
    if (this.state.closed) return
    this.state.barOrders.set(data.bar, nextMarketOrder())
    if (data.observed_at != null) this.state.barObservations.set(data.bar, data.observed_at)
    if (!this.paused) {
      if(isTickPeriod(data.timeframe))this.state.ticks.receive(data.symbol,data.timeframe,data.bar)
      else {
      const expected = this.state.lastCloses.get(key)
      if (expected !== undefined && data.bar.time > expected) this.beginRepair(key)
      const repair = this.state.repairs.get(key)
      if (repair) {
        repair.bars.set(data.bar.time, data.bar)
        if (repair.bars.size > 2000) repair.bars.delete(Math.min(...repair.bars.keys()))
      } else this.publish(key, data.bar)
      }
    }
    // Historical repair bars must update charts, never execute live orders.
    if(data.live===true && data.bar.close > 0 && freshObservation(data.observed_at)) {
      const quote = { price: data.bar.close, observedAt: data.observed_at! }
      const previous = this.latestQuotes.get(data.symbol)
      if (!previous || quote.observedAt >= previous.observedAt) {
        this.latestQuotes.set(data.symbol, quote)
        try { this.onQuote?.(data.symbol, quote) } catch (error) { console.error('Chart quote display failed', error) }
        // Candle channels have separate periods; the current tradable price belongs
        // to the symbol. A 5m chart tick must also reach orders watching its 1m feed.
        for (const [channel, listeners] of this.quoteCallbacks) {
          if (JSON.parse(channel)[0] === data.symbol) for (const cb of listeners) {
            try { cb(quote) } catch (error) { console.error('Chart quote consumer failed', error) }
          }
        }
      }
    }
  }
  private receiveStatus(key: string, data: MarketStatusMessage) {
    if (this.state.closed) return
    const previous = this.state.statuses.get(key)?.status
    if (data.status === 'live' && previous && previous !== 'live') this.beginRepair(key)
    this.state.statuses.set(key,{status:data.status,error:data.error})
    if (!this.state.historyErrors.has(key)) this.state.status(data.symbol,data.status,data.error,data.timeframe)
  }

  destroy() {
    for (const release of this.subscriptions.values()) release()
    for (const key of this.state.repairs.keys()) this.cancelRepair(key)
    this.subscriptions.clear()
    this.quoteCallbacks.clear()
    this.latestQuotes.clear()
  }
}
