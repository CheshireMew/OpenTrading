import type { DataProvider, BarRange, SymbolDescriptor, SymbolInfo } from '@luxalgo/vela'
import type { OHLCV } from '@luxalgo/vela'
import { chartApi, type ChartSymbol } from './api'
import { sharedMarketStream, type MarketBarMessage, type MarketStatusMessage } from './marketStream'
import { cw, exchangeLabel } from './locale'
import { catalogSymbolIcon } from './symbolIcons'
import { marketLabelKey, marketSymbolType } from './symbolSearch'

export const timeframes:Record<string,string> = {'1':'1m','5':'5m','15':'15m','30':'30m','60':'1h','240':'4h','D':'1d','1D':'1d','W':'1w','1W':'1w','M':'1M','1M':'1M'}
export const velaTimeframe = (value: string) => Object.keys(timeframes).find(key => timeframes[key] === value) ?? value
export const velaSymbol = (id:string) => 'opentrading:' + id
export const fromVela = (id:string) => id.replace(/^(?:opentrading|heimdall|replay\d*):/,'')
export type LiveQuote = { price: number; observedAt: number }
type HistoryRepair = { abort: AbortController; bars: Map<number, OHLCV>; failures: number; timer?: ReturnType<typeof setTimeout> }

export class OpenTradingProvider implements DataProvider {
  catalog:ChartSymbol[] = []
  statuses = new Map<string,{status:string;error?:string}>()
  private subscriptions=new Map<string,()=>void>()
  private closed = false
  private paused = false
  private callbacks = new Map<string,Set<(bar:OHLCV)=>void>>()
  private quoteCallbacks = new Map<string,Set<(quote:LiveQuote)=>void>>()
  private requests = new Set<AbortController>()
  private inFlight = new Map<string,Promise<OHLCV[]>>()
  private catalogRequests = new Map<string, Promise<void>>()
  private lastBars = new Map<string, number>()
  private lastCloses = new Map<string, number>()
  private repairs = new Map<string, HistoryRepair>()
  private historyErrors = new Set<string>()
  constructor(private status:(symbol:string,status:string,error?:string)=>void,
    private discovered?: (symbol: ChartSymbol) => void) {}
  async resolve(ticker:string):Promise<ChartSymbol> {
    const normalized = fromVela(ticker)
    if (this.closed) throw new DOMException('Chart disposed', 'AbortError')
    if (!this.catalog.length) this.catalog = await chartApi.symbols(normalized)
    if (this.closed) throw new DOMException('Chart disposed', 'AbortError')
    const parts = normalized.split(':')
    const symbol = parts[parts.length-1]!.replace(/\.P$/, '')
    const exchange = parts.length > 1 ? parts[0]!.toLowerCase() : 'binance'
    const market = parts.length > 2 ? parts[1]!.toLowerCase() : normalized.endsWith('.P') ? 'usdm' : 'spot'
    const find = () => this.catalog.find(s => s.id === normalized)
      ?? this.catalog.find(s => s.symbol === symbol && s.exchange === exchange && s.market === market)
    let result = find()
    if (!result) {
      // Catalogs publish independently. A saved layout may refer to a venue
      // that is still loading; never substitute another market with that symbol.
      const key = `${exchange}:${market}:${symbol}`
      let request = this.catalogRequests.get(key)
      if (!request) {
        request = chartApi.symbols(key).then(catalog => {
          if (!this.closed) this.catalog.splice(0, this.catalog.length, ...catalog)
        }).finally(() => { this.catalogRequests.delete(key) })
        this.catalogRequests.set(key, request)
      }
      await request
      result = find()
      if (result && !this.closed) this.discovered?.(result)
    }
    if (!result) throw new Error(cw('symbolUnavailable',{symbol:ticker}))
    return result
  }
  async listSymbols():Promise<SymbolDescriptor[]> {
    if (!this.catalog.length) this.catalog = await chartApi.symbols()
    return this.catalog.map(s=>({ticker:s.id,description:`${s.name} · ${exchangeLabel(s.exchange)} · ${cw(marketLabelKey(s.market))}`,type:marketSymbolType(s.market),market:s.market}))
  }
  resolveSymbolIcon(symbol: SymbolDescriptor) { return catalogSymbolIcon(this.catalog, symbol.ticker) }
  async getSymbolInfo(ticker:string):Promise<SymbolInfo> {
    const s = await this.resolve(ticker)
    return { ...s.metadata,ticker:s.symbol,tickerid:velaSymbol(s.id),prefix:s.exchange,currency:s.currency,
      timezone:s.timezone,session:s.session,type:marketSymbolType(s.market),description:s.name}
  }
  async preload(ticker: string, timeframe: string, signal: AbortSignal) {
    const info = await this.resolve(ticker), tf = timeframes[timeframe] ?? timeframe
    if (this.closed || signal.aborted || !info.timeframes.includes(tf)) return
    await chartApi.bars({ symbol: info.id, timeframe: tf, end: Date.now(), limit: 200 }, signal)
  }
  async getBars(ticker:string,timeframe:string,range:BarRange):Promise<OHLCV[]> {
    const info = await this.resolve(ticker)
    const tf = timeframes[timeframe] ?? timeframe
    if (!info.timeframes.includes(tf)) throw new Error(cw('onlyTimeframes',{symbol:info.name,timeframes:info.timeframes.join(', ')}))
    const key = JSON.stringify([info.id,tf,range])
    if (this.inFlight.has(key)) return this.inFlight.get(key)!
    const run = this.load(info,tf,range)
    this.inFlight.set(key,run)
    try { return await run } finally { this.inFlight.delete(key) }
  }
  async getBarsProgressive(ticker:string,timeframe:string,range:BarRange,onBatch:(bars:OHLCV[])=>void,opts?:{signal?:AbortSignal}) {
    const info=await this.resolve(ticker),tf=timeframes[timeframe]??timeframe
    if(!info.timeframes.includes(tf))throw new Error(cw('unsupportedTimeframe',{symbol:info.name,timeframe:tf}))
    if (range.from !== undefined || (range.limit ?? 1000) <= 200) return this.load(info,tf,range,opts?.signal,onBatch)
    const target = range.limit ?? 1000, end = range.to ?? Date.now()
    const query = { symbol: info.id, timeframe: tf, end, limit: 200 }
    const cached = chartApi.cachedBars?.(query)?.bars.filter(bar => bar.time <= end).slice(-200) ?? []
    if (cached.length && !opts?.signal?.aborted) onBatch(cached)
    const head = await this.load(info,tf,{ ...range, to: end, limit: 200 },opts?.signal)
    if (opts?.signal?.aborted || !head.length) return head
    onBatch(head)
    const older = await this.load(info,tf,{ to: head[0]!.time - 1, limit: target - head.length },opts?.signal,
      bars => onBatch([...bars, ...head]))
    return [...older, ...head]
  }
  private async load(info:ChartSymbol,tf:string,range:BarRange,signal?:AbortSignal,onBatch?:(bars:OHLCV[])=>void):Promise<OHLCV[]> {
    const abort = new AbortController()
    const stop=()=>abort.abort()
    signal?.addEventListener('abort',stop,{once:true})
    if(signal?.aborted)abort.abort()
    this.requests.add(abort)
    const forward = range.from !== undefined
    const target = range.limit ?? (forward ? Infinity : 1000)
    let end = range.to ?? Date.now()
    let start = range.from
    const collected:OHLCV[] = []
    try {
      while (collected.length<target && !this.closed) {
        const query:Record<string,string|number> = {symbol:info.id,timeframe:tf,end,limit:Math.min(target-collected.length,1000)}
        if (start!==undefined) query.start = start
        const result = await chartApi.bars(query,abort.signal)
        // A page's historical close-only flag must not mutate the catalog's
        // capability or the user's active price style during a history load.
        const { close_only: _pageCloseOnly, ...symbol } = result.symbol
        Object.assign(info,symbol)
        if (!result.bars.length) break
        collected.push(...result.bars)
        if(!forward)onBatch?.([...collected].sort((a,b)=>a.time-b.time))
        if (forward) {
          const next = result.bars[result.bars.length-1]!.closeTime
          if (next <= start! || next > end) break
          start = next
          continue
        }
        const next = result.bars[0]!.time - 1
        if (next>=end || (range.from!==undefined && next<range.from)) break
        end=next
      }
      const result = [...new Map(collected.map(b=>[b.time,b])).values()].sort((a,b)=>a.time-b.time)
      if (this.historyErrors.delete(info.id)) {
        const connection = this.statuses.get(info.id)
        this.status(info.id, connection?.status ?? 'connecting', connection?.error)
      }
      const key = JSON.stringify([info.id, tf])
      if (result.length && !this.repairs.has(key)) this.rememberBar(key, result[result.length - 1]!)
      return result
    } catch(error) {
      if(abort.signal.aborted)return collected.sort((a,b)=>a.time-b.time)
      this.historyErrors.add(info.id)
      this.status(info.id,'error',String(error))
      throw error
    } finally { this.requests.delete(abort);signal?.removeEventListener('abort',stop) }
  }
  subscribe(ticker:string,timeframe:string,onBar:(bar:OHLCV)=>void) {
    const symbol = fromVela(ticker), tf=timeframes[timeframe]??timeframe
    const key=JSON.stringify([symbol,tf])
    let listeners=this.callbacks.get(key)
    if (!listeners) { listeners=new Set();this.callbacks.set(key,listeners) }
    listeners.add(onBar)
    this.syncSubscription(key)
    return ()=>{
      listeners!.delete(onBar)
      if (!listeners!.size) { this.callbacks.delete(key);this.cancelRepair(key) }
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
  private syncSubscription(key: string) {
    const wanted = this.quoteCallbacks.has(key) || !this.paused && this.callbacks.has(key)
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
    const repair = this.repairs.get(key)
    if (repair) { clearTimeout(repair.timer);repair.abort.abort();this.repairs.delete(key) }
  }
  refresh(ticker: string, timeframe: string) {
    if (!this.closed && !this.paused) sharedMarketStream.refresh(fromVela(ticker), timeframes[timeframe] ?? timeframe)
  }
  private publish(key: string, bar: OHLCV) {
    this.rememberBar(key, bar)
    for (const callback of this.callbacks.get(key) ?? []) callback(bar)
  }
  private rememberBar(key: string, bar: OHLCV) {
    this.lastBars.set(key, Math.max(this.lastBars.get(key) ?? 0, bar.time))
    const closeTime = (bar as OHLCV & { closeTime?: number }).closeTime
    if (typeof closeTime === 'number' && Number.isFinite(closeTime))
      this.lastCloses.set(key, Math.max(this.lastCloses.get(key) ?? 0, closeTime))
  }
  private beginRepair(key: string) {
    if (this.closed || this.paused || !this.callbacks.has(key) || !this.lastBars.has(key) || this.repairs.has(key)) return
    const repair = { abort: new AbortController(), bars: new Map<number, OHLCV>(), failures: 0 }
    this.repairs.set(key, repair)
    void this.repairHistory(key, repair)
  }
  private async repairHistory(key: string, repair: HistoryRepair) {
    const current = () => !this.closed && !this.paused && this.repairs.get(key) === repair && this.callbacks.has(key)
    const [symbol, tf] = JSON.parse(key)
    try {
      const info = await this.resolve(symbol)
      // Include the last displayed candle again: it may have closed while the
      // page was hidden. Commit completed pages so a long outage uses bounded
      // temporary memory and a later failure resumes from verified progress.
      let cursor = this.lastBars.get(key)!
      const end = Date.now()
      while (current() && cursor <= end) {
        const bars = await this.load(info, tf, { from: cursor, to: end, limit: 1000 }, repair.abort.signal)
        if (!current()) return
        for (const bar of bars) {
          if (!current()) return
          this.publish(key, repair.bars.get(bar.time) ?? bar)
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
        if (bar.time < (this.lastBars.get(key) ?? 0)) continue
        const expected = this.lastCloses.get(key)
        if (info.session === '24x7' && expected !== undefined && bar.time > expected) throw new Error(cw('loadFailed'))
        this.publish(key, bar)
      }
      this.repairs.delete(key)
    } catch (cause) {
      if (!current()) return
      this.historyErrors.add(symbol)
      this.status(symbol, 'error', String(cause))
      repair.failures++
      repair.timer = setTimeout(() => void this.repairHistory(key, repair), Math.min(30_000, 1500 * 2 ** Math.min(repair.failures, 4)))
    }
  }
  setPaused(paused: boolean) {
    if (this.closed || this.paused === paused) return
    this.paused = paused
    if (paused) for (const key of this.repairs.keys()) this.cancelRepair(key)
    for (const key of new Set([...this.callbacks.keys(), ...this.quoteCallbacks.keys()])) {
      if (!paused) this.beginRepair(key)
      this.syncSubscription(key)
    }
  }
  private receiveBar(key: string, data: MarketBarMessage) {
    if (this.closed) return
    if (!this.paused) {
      const expected = this.lastCloses.get(key)
      if (expected !== undefined && data.bar.time > expected) this.beginRepair(key)
      const repair = this.repairs.get(key)
      if (repair) {
        repair.bars.set(data.bar.time, data.bar)
        if (repair.bars.size > 2000) repair.bars.delete(Math.min(...repair.bars.keys()))
      } else this.publish(key, data.bar)
    }
    // Historical repair bars must update charts, never execute live orders.
    if(data.live===true && typeof data.observed_at === 'number' && Number.isFinite(data.observed_at))
      for(const cb of this.quoteCallbacks.get(key)??[]) cb({price:data.bar.close,observedAt:data.observed_at})
  }
  private receiveStatus(key: string, data: MarketStatusMessage) {
    if (this.closed) return
    const previous = this.statuses.get(data.symbol)?.status
    if (data.status === 'live' && previous && previous !== 'live') this.beginRepair(key)
    this.statuses.set(data.symbol,{status:data.status,error:data.error})
    if (!this.historyErrors.has(data.symbol)) this.status(data.symbol,data.status,data.error)
  }
  destroy() {
    this.closed=true
    for (const release of this.subscriptions.values()) release()
    for (const key of this.repairs.keys()) this.cancelRepair(key)
    for(const request of this.requests) request.abort()
    this.callbacks.clear();this.subscriptions.clear()
    this.quoteCallbacks.clear()
    this.lastBars.clear()
    this.lastCloses.clear()
    this.historyErrors.clear()
  }
}
