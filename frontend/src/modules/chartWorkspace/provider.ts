import type { DataProvider, BarRange, SymbolDescriptor, SymbolInfo } from '@luxalgo/vela'
import type { OHLCV } from '@luxalgo/vela'
import { chartApi, type ChartSymbol } from './api'
import { sharedMarketStream, type MarketBarMessage, type MarketStatusMessage } from './marketStream'
import { cw, exchangeLabel } from './locale'
import { catalogSymbolIcon } from './symbolIcons'
import { marketLabelKey, marketSymbolType } from './symbolSearch'
import { MarketSeriesCache } from './marketSeriesCache'
import { marketResponseOrder, nextMarketOrder } from './marketObservation'
import { freshObservation } from './quoteFreshness'
import {backendTimeframe,velaTimeframe,supportsTimeframe,periodDuration} from './intervals.mjs'
import {TickSeries,isTickPeriod,type TickRange} from './tickSeries'

export const timeframes:Record<string,string> = new Proxy({'1':'1m','5':'5m','15':'15m','30':'30m','60':'1h','240':'4h','D':'1d','1D':'1d','W':'1w','1W':'1w','M':'1M','1M':'1M'} as Record<string,string>,{get:(target,key)=>typeof key==='string'?(target[key]??backendTimeframe(key)):Reflect.get(target,key)})
export {velaTimeframe}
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
  private latestQuotes = new Map<string, LiveQuote>()
  private requests = new Set<AbortController>()
  private inFlight = new Map<string,Promise<OHLCV[]>>()
  private catalogRequests = new Map<string, Promise<void>>()
  private lastBars = new Map<string, number>()
  private lastCloses = new Map<string, number>()
  private repairs = new Map<string, HistoryRepair>()
  private historyErrors = new Set<string>()
  private series = new MarketSeriesCache()
  // Only the most recently requested large secondary series. Never mix
  // these snapshots into the progressive primary feed or live observations.
  private history?: {key:string; expires:number; bars:Map<number,OHLCV>}
  private ticks=new TickSeries((query,signal)=>chartApi.tickBars(query,signal),(key,bar)=>{
    this.rememberBar(key,bar)
    for(const callback of this.callbacks.get(key)??[])try{callback(bar)}catch(error){console.error('Chart bar consumer failed',error)}
  },(key,cause)=>{
    const [symbol,tf]=JSON.parse(key);this.historyErrors.add(key);this.status(symbol,'error',String(cause),tf)
  },key=>{
    const [symbol,tf]=JSON.parse(key);this.historyErrors.delete(key);const connection=this.statuses.get(key);this.status(symbol,connection?.status??'live',connection?.error,tf)
  })
  private barOrders = new WeakMap<OHLCV, number>()
  private barObservations = new WeakMap<OHLCV, number>()
  private orderOf = (bar: OHLCV) => this.barOrders.get(bar) ?? 0
  private observationOf = (bar: OHLCV) => this.barObservations.get(bar)
  constructor(private status:(symbol:string,status:string,error?:string,timeframe?:string)=>void,
    private discovered?: (symbol: ChartSymbol) => void,
    private onQuote?: (symbol: string, quote: LiveQuote) => void) {}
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
      ?? this.catalog.find(s => ['stock','etf'].includes(s.market)&&(s.id.toLowerCase()===normalized.toLowerCase()||s.aliases?.some(alias=>alias.toLowerCase()===normalized.toLowerCase())))
      ?? this.catalog.find(s => s.symbol === symbol && s.exchange === exchange && s.market === market)
    let result = find()
    if (!result||result.metadata?.symbol_verified===false) {
      // Catalogs publish independently. A saved layout may refer to a venue
      // that is still loading; never substitute another market with that symbol.
      const key = result?.metadata?.symbol_verified===false?result.id:/^(?:NASDAQ|NYSE|AMEX|NYSEARCA|BATS|SSE|SZSE|HKEX|XETRA):/i.test(normalized)||/\.US$/i.test(normalized)?normalized:`${exchange}:${market}:${symbol}`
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
    return this.catalog.map(s=>({ticker:s.id,description:`${s.name} · ${exchangeLabel(s.exchange)} · ${cw(marketLabelKey(s.market))}`,type:s.metadata?.price_basis === 'reference_index' ? 'index' : marketSymbolType(s.market),market:s.market}))
  }
  resolveSymbolIcon(symbol: SymbolDescriptor) { return catalogSymbolIcon(this.catalog, symbol.ticker) }
  async getSymbolInfo(ticker:string):Promise<SymbolInfo> {
    const s = await this.resolve(ticker)
    return { ...s.metadata,ticker:s.symbol,tickerid:velaSymbol(s.id),prefix:s.exchange,currency:s.currency,
      timezone:s.timezone,session:s.session,type:s.metadata?.price_basis === 'reference_index' ? 'index' : marketSymbolType(s.market),description:s.name}
  }
  async preload(ticker: string, timeframe: string, signal: AbortSignal) {
    const info = await this.resolve(ticker), tf = timeframes[timeframe] ?? timeframe
    if (this.closed || signal.aborted || !supportsTimeframe(info,tf)) return
    if(isTickPeriod(tf)){await this.ticks.load(info.id,tf,{limit:tf==='1000T'?16:200},signal);return}
    const version = nextMarketOrder()
    const limit = this.fixedStep(info,tf) ? 1000 : 200
    const result = await chartApi.bars({ symbol: info.id, timeframe: tf, end: Date.now(), limit }, signal)
    if (!this.closed && !signal.aborted) this.series.merge(JSON.stringify([info.id, tf]), result.bars, marketResponseOrder(result) ?? version, result.observed_at ?? undefined)
  }
  async getBars(ticker:string,timeframe:string,range:BarRange):Promise<OHLCV[]> {
    const info = await this.resolve(ticker)
    const tf = timeframes[timeframe] ?? timeframe
    if (!supportsTimeframe(info,tf)) throw new Error(cw('unsupportedTimeframe',{symbol:info.name,timeframe:tf}))
    if(isTickPeriod(tf))return this.ticks.load(info.id,tf,range as TickRange)
    const key = JSON.stringify([info.id,tf,range])
    if (this.inFlight.has(key)) return this.inFlight.get(key)!
    const run = this.loadRange(info,tf,range)
    this.inFlight.set(key,run)
    try { return await run } finally { this.inFlight.delete(key) }
  }
  private fixedStep(info:ChartSymbol,tf:string) {
    if(!['spot','usdm'].includes(info.market)||info.session&&info.session!=='24x7'||
      !info.timeframes.includes(tf)||!/^\d+[mh]$/.test(tf))return 0
    const step=periodDuration(tf)
    return 86400000%step?0:step
  }
  private async loadRange(info:ChartSymbol,tf:string,range:BarRange):Promise<OHLCV[]> {
    const target=range.limit??0,step=this.fixedStep(info,tf)
    if(range.from!==undefined||target<=1000||!step)return this.load(info,tf,range)
    const key=JSON.stringify([info.id,tf]),now=Date.now()
    if(this.history?.key!==key||this.history.expires<=now)
      this.history={key,expires:now+30*60_000,bars:new Map()}
    return this.historyPages(info,tf,Math.min(range.to??now,now),target,step,this.history.bars)
  }

  // Keep closed pages on fixed UTC boundaries. A one-candle pan must not
  // change every URL in the browser and the chart service's history cache.
  private async historyPages(info:ChartSymbol,tf:string,end:number,target:number,step:number,
    cache?:Map<number,OHLCV>,signal?:AbortSignal):Promise<OHLCV[]> {
    const now=Date.now(),pages:OHLCV[][]=[]
    const read=async(to:number,limit:number)=>{
      const last=Math.floor(to/step)*step
      if(cache){
        const found:OHLCV[]=[]
        for(let time=last-(limit-1)*step;time<=last;time+=step){
          const bar=cache.get(time)
          if(!bar)break
          found.push(bar)
        }
        if(found.length===limit)return found
      }
      const rows=await this.load(info,tf,{to,limit},signal)
      if(cache){
        for(const bar of rows as (OHLCV&{closed?:boolean;closeTime?:number})[]){
          if(bar.closed&&bar.closeTime===bar.time+step&&bar.closeTime<=now-step)cache.set(bar.time,bar)
        }
        while(cache.size>24000)cache.delete(cache.keys().next().value!)
      }
      return rows
    }
    // Each completed read frees a slot, even when the first request is slow.
    // Stop scheduling at the first evidence of a gap or a listing boundary.
    let cursor=end,count=target,invalid=false
    const queue:{to:number;rows:OHLCV[]}[]=[]
    const run=async()=>{
      while(count>0&&cursor>=0&&!invalid&&!this.closed&&!signal?.aborted){
        const to=cursor,index=Math.floor(to/step)
        // Keep one complete oldest block for the next Pine pan. The primary
        // chart only needs its requested depth, without an extra partial page.
        const limit=Math.min(index+1,cache?index%1000||1000:Math.min(1000,count))
        const slot={to,rows:[] as OHLCV[]}
        queue.push(slot)
        cursor=(index-limit+1)*step-1
        const expected=cursor+1
        count-=limit
        slot.rows=await read(to,limit)
        if(slot.rows[0]?.time!==expected)invalid=true
      }
    }
    try { await Promise.all(Array.from({length:4},run)) }
    finally { invalid=true }
    if(this.closed||signal?.aborted)return []
    let remaining=target
    for(const {to,rows} of queue){
      if(to!==end)break
      if(!rows.length)return pages.reverse().flat()
      pages.push(rows.length>remaining?rows.slice(-remaining):rows)
      remaining-=rows.length
      const next=rows[0]!.time-1
      if(next>=end||remaining<=0)return pages.reverse().flat()
      end=next
    }
    // Never infer the next cursor across a suspension or a gap.
    if(remaining>0&&end>=0)pages.push(await this.load(info,tf,{to:end,limit:remaining},signal))
    return pages.reverse().flat()
  }
  async getBarsProgressive(ticker:string,timeframe:string,range:BarRange,onBatch:(bars:OHLCV[])=>void,opts?:{signal?:AbortSignal}) {
    const info=await this.resolve(ticker),tf=timeframes[timeframe]??timeframe
    if(!supportsTimeframe(info,tf))throw new Error(cw('unsupportedTimeframe',{symbol:info.name,timeframe:tf}))
    if(isTickPeriod(tf))return this.ticks.load(info.id,tf,range as TickRange,opts?.signal,onBatch)
    if (range.from !== undefined || range.to !== undefined && range.to < Date.now() - 2000)
      return this.load(info,tf,range,opts?.signal,onBatch)
    const target = range.limit ?? 1000, end = range.to ?? Date.now()
    // On continuous markets the default chart fits in a single response.
    // Use the same request for hover, switch and preload, including in-flight reads.
    const step = this.fixedStep(info,tf)
    const key = JSON.stringify([info.id, tf]), previewCount = Math.min(target, step ? 1000 : 200)
    const query = { symbol: info.id, timeframe: tf, end, limit: previewCount }
    if (!this.series.read(key).length) {
      const preview = chartApi.cachedBars?.(query)
      if (preview?.bars.length) this.series.merge(key, preview.bars, marketResponseOrder(preview) ?? 0, preview.observed_at ?? undefined)
    }
    const snapshot = () => this.series.read(key, target)
    const cached = snapshot()
    if (cached.length && !opts?.signal?.aborted) onBatch(cached)
    if (opts?.signal?.aborted || this.closed) return cached
    const head = await this.load(info,tf,cached.length
      ? { from: cached[cached.length - 1]!.time, to: end }
      : { ...range, to: end, limit: previewCount },opts?.signal)
    if (opts?.signal?.aborted || this.closed) return snapshot()
    this.series.merge(key, head, this.orderOf, this.observationOf)
    let current = snapshot()
    if (!current.length) return current
    onBatch(current)
    if (!cached.length && head.length < previewCount) this.series.markExhausted(key)
    if (current.length < target && !this.series.exhausted(key)) {
      const remaining = target - current.length
      const to = current[0]!.time - 1
      const older = step && remaining > 1000
        ? await this.historyPages(info,tf,to,remaining,step,undefined,opts?.signal)
        : await this.load(info,tf,{ to, limit: remaining },opts?.signal, bars => {
          if (!opts?.signal?.aborted && !this.closed) { this.series.merge(key, bars, this.orderOf, this.observationOf); onBatch(snapshot()) }
        })
      if (!opts?.signal?.aborted && !this.closed) {
        this.series.merge(key, older, this.orderOf, this.observationOf)
        if (older.length < remaining) this.series.markExhausted(key)
        if (step && remaining > 1000) onBatch(snapshot())
      }
    }
    return snapshot()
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
        const requestedOrder = nextMarketOrder()
        const result = await chartApi.bars(query,abort.signal)
        const responseOrder = marketResponseOrder(result) ?? requestedOrder
        for (const bar of result.bars) {
          this.barOrders.set(bar, responseOrder)
          if (result.observed_at != null) this.barObservations.set(bar, result.observed_at)
        }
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
      const key = JSON.stringify([info.id, tf])
      if (this.historyErrors.delete(key)) {
        const connection = this.statuses.get(key)
        this.status(info.id, connection?.status ?? 'connecting', connection?.error, tf)
      }
      if (result.length && !this.repairs.has(key)) this.rememberBar(key, result[result.length - 1]!)
      return result
    } catch(error) {
      if(abort.signal.aborted)return collected.sort((a,b)=>a.time-b.time)
      this.historyErrors.add(JSON.stringify([info.id, tf]))
      this.status(info.id,'error',String(error),tf)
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
  latestQuote(ticker: string): LiveQuote | undefined {
    const quote = this.latestQuotes.get(fromVela(ticker))
    return quote && freshObservation(quote.observedAt) ? { ...quote } : undefined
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
    this.ticks.cancel(key)
    const repair = this.repairs.get(key)
    if (repair) { clearTimeout(repair.timer);repair.abort.abort();this.repairs.delete(key) }
  }
  refresh(ticker: string, timeframe: string) {
    if (!this.closed && !this.paused) sharedMarketStream.refresh(fromVela(ticker), timeframes[timeframe] ?? timeframe)
  }
  private publish(key: string, bar: OHLCV, historical = false) {
    if(this.history?.key===key)this.history.bars.delete(bar.time)
    if (historical) {
      this.series.merge(key, [bar], this.orderOf, this.observationOf)
      bar = this.series.get(key, bar.time) ?? bar
    } else {
      bar = this.series.publish(key, bar, this.observationOf(bar)) ?? bar
    }
    this.rememberBar(key, bar)
    for (const callback of this.callbacks.get(key) ?? []) {
      try { callback(bar) } catch (error) { console.error('Chart bar consumer failed', error) }
    }
  }
  private rememberBar(key: string, bar: OHLCV) {
    this.lastBars.set(key, Math.max(this.lastBars.get(key) ?? 0, bar.time))
    const closeTime = (bar as OHLCV & { closeTime?: number }).closeTime
    if (typeof closeTime === 'number' && Number.isFinite(closeTime))
      this.lastCloses.set(key, Math.max(this.lastCloses.get(key) ?? 0, closeTime))
  }
  private beginRepair(key: string) {
    if (this.closed || this.paused || !this.callbacks.has(key) || !this.lastBars.has(key) || this.repairs.has(key)) return
    if(isTickPeriod(JSON.parse(key)[1])){this.ticks.repair(key);return}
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
        if (bar.time < (this.lastBars.get(key) ?? 0)) continue
        const expected = this.lastCloses.get(key)
        if (info.session === '24x7' && expected !== undefined && bar.time > expected) throw new Error(cw('loadFailed'))
        this.publish(key, bar)
      }
      this.repairs.delete(key)
    } catch (cause) {
      if (!current()) return
      this.historyErrors.add(key)
      this.status(symbol, 'error', String(cause), tf)
      repair.failures++
      repair.timer = setTimeout(() => void this.repairHistory(key, repair), Math.min(30_000, 1500 * 2 ** Math.min(repair.failures, 4)))
    }
  }
  setPaused(paused: boolean) {
    if (this.closed || this.paused === paused) return
    this.paused = paused
    if(paused)this.ticks.pause()
    if (paused) for (const key of this.repairs.keys()) this.cancelRepair(key)
    for (const key of new Set([...this.callbacks.keys(), ...this.quoteCallbacks.keys()])) {
      if (!paused) this.beginRepair(key)
      this.syncSubscription(key)
    }
  }
  private receiveBar(key: string, data: MarketBarMessage) {
    if (this.closed) return
    this.barOrders.set(data.bar, nextMarketOrder())
    if (data.observed_at != null) this.barObservations.set(data.bar, data.observed_at)
    if (!this.paused) {
      if(isTickPeriod(data.timeframe))this.ticks.receive(data.symbol,data.timeframe,data.bar)
      else {
      const expected = this.lastCloses.get(key)
      if (expected !== undefined && data.bar.time > expected) this.beginRepair(key)
      const repair = this.repairs.get(key)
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
    if (this.closed) return
    const previous = this.statuses.get(key)?.status
    if (data.status === 'live' && previous && previous !== 'live') this.beginRepair(key)
    this.statuses.set(key,{status:data.status,error:data.error})
    if (!this.historyErrors.has(key)) this.status(data.symbol,data.status,data.error,data.timeframe)
  }
  destroy() {
    this.closed=true
    for (const release of this.subscriptions.values()) release()
    for (const key of this.repairs.keys()) this.cancelRepair(key)
    for(const request of this.requests) request.abort()
    this.callbacks.clear();this.subscriptions.clear()
    this.quoteCallbacks.clear()
    this.latestQuotes.clear()
    this.lastBars.clear()
    this.lastCloses.clear()
    this.historyErrors.clear()
    this.series.clear()
    this.history=undefined
    this.ticks.destroy()
  }
}
