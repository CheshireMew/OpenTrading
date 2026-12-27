import type { DataProvider, BarRange, SymbolDescriptor, OHLCV } from '@luxalgo/vela'
import type { ChartPreview } from '../chartData/history'
import type { ChartSymbol } from './api'
import { ProviderCatalog } from './providerCatalog'
import { ProviderHistory } from './providerHistory'
import { ProviderLive, type LiveQuote } from './providerLive'
import { ProviderSeries, type ProviderStatus } from './providerSeries'

export type { LiveQuote } from './providerLive'
export { fromVela, velaSymbol, timeframes, velaTimeframe } from './marketIdentity'

export class OpenTradingProvider implements DataProvider {
  private readonly directory: ProviderCatalog
  private readonly state: ProviderSeries
  private readonly history: ProviderHistory
  private readonly live: ProviderLive
  // A ranked preview consumes its initial page once. Keep its indicator
  // budget independent of preview, which is cleared after the first load.
  supplementIndicatorHistory = true

  constructor(status: ProviderStatus, discovered?: (symbol: ChartSymbol) => void,
              onQuote?: (symbol: string, quote: LiveQuote) => void) {
    this.directory = new ProviderCatalog(discovered)
    this.state = new ProviderSeries(status)
    this.history = new ProviderHistory(this.directory, this.state)
    this.live = new ProviderLive(this.directory, this.state, this.history, onQuote)
  }

  get catalog() { return this.directory.catalog }
  set catalog(value: ChartSymbol[]) { this.directory.catalog = value }
  get preview() { return this.directory.preview }
  set preview(value: ChartPreview | undefined) { this.directory.preview = value }
  get statuses() { return this.state.statuses }

  resolve(ticker: string) { return this.directory.resolve(ticker) }
  listSymbols() { return this.directory.listSymbols() }
  resolveSymbolIcon(symbol: SymbolDescriptor) { return this.directory.resolveSymbolIcon(symbol) }
  getSymbolInfo(ticker: string) { return this.directory.getSymbolInfo(ticker) }

  historyTrimmed(symbol: string, tf: string) { return this.history.historyTrimmed(symbol, tf) }
  preload(ticker: string, tf: string, signal: AbortSignal) { return this.history.preload(ticker, tf, signal) }
  getBars(ticker: string, tf: string, range: BarRange) { return this.history.getBars(ticker, tf, range) }
  getBarsProgressive(ticker: string, tf: string, range: BarRange, onBatch: (bars: OHLCV[]) => void,
                     opts?: { signal?: AbortSignal }) {
    return this.history.getBarsProgressive(ticker, tf, range, onBatch, opts)
  }

  subscribe(ticker: string, tf: string, onBar: (bar: OHLCV) => void) {
    return this.live.subscribe(ticker, tf, onBar)
  }
  subscribeQuotes(ticker: string, tf: string, onQuote: (quote: LiveQuote) => void) {
    return this.live.subscribeQuotes(ticker, tf, onQuote)
  }
  latestQuote(ticker: string) { return this.live.latestQuote(ticker) }
  refresh(ticker: string, tf: string) { this.live.refresh(ticker, tf) }
  setPaused(paused: boolean) { this.live.setPaused(paused) }

  destroy() {
    this.state.closed = true
    this.directory.destroy()
    this.live.destroy()
    this.history.destroy()
    this.state.destroy()
  }
}
