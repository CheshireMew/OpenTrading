import type { ChartPreview } from '../chartData/history'
import { incompletePage } from '../chartData/barCoverage'
import type { BarRange, OHLCV } from '@luxalgo/vela'
import { cw } from './locale'
import { fromVela, timeframes } from './marketIdentity'
import { supportsTimeframe, periodDuration } from './intervals.mjs'
import { isTickPeriod, type TickRange } from './tickSeries'
import type { ProviderSeries } from './providerSeries'
import type { ProviderCatalog } from './providerCatalog'
import { chartApi, type ChartSymbol } from './api'
import { marketResponseOrder, nextMarketOrder } from './marketObservation'

export class ProviderHistory {
  private requests = new Set<AbortController>()
  private inFlight = new Map<string,Promise<OHLCV[]>>()
  private trimmedStarts = new Map<string, number>()
  // Only the most recently requested large secondary series. Never mix
  // these snapshots into the progressive primary feed or live observations.
  private history?: {key:string; expires:number; bars:Map<number,OHLCV>}

  constructor(
    private directory: ProviderCatalog,
    private state: ProviderSeries,
  ) {}

  invalidate(key: string, time: number) {
    if (this.history?.key === key) this.history.bars.delete(time)
  }

  destroy() {
    for (const request of this.requests) request.abort()
    this.trimmedStarts.clear()
    this.history = undefined
  }

  historyTrimmed(symbol: string, tf: string) {
    const key = JSON.stringify([symbol, tf])
    const first = this.trimmedStarts.get(key)
    return first !== undefined && !!this.state.series.get(key, first)
  }
  async preload(ticker: string, timeframe: string, signal: AbortSignal) {
    const info = await this.directory.resolve(ticker), tf = timeframes[timeframe] ?? timeframe
    if (this.state.closed || signal.aborted || !supportsTimeframe(info,tf)) return
    if(isTickPeriod(tf)){await this.state.ticks.load(info.id,tf,{limit:tf==='1000T'?16:200},signal);return}
    const version = nextMarketOrder()
    const limit = this.fixedStep(info,tf) ? 1000 : 200
    const result = await chartApi.bars({ symbol: info.id, timeframe: tf, end: Date.now(), limit }, signal)
    if (!this.state.closed && !signal.aborted) this.state.series.merge(JSON.stringify([info.id, tf]), result.bars, marketResponseOrder(result) ?? version, result.observed_at ?? undefined)
  }
  async getBars(ticker:string,timeframe:string,range:BarRange):Promise<OHLCV[]> {
    const info = await this.directory.resolve(ticker)
    const tf = timeframes[timeframe] ?? timeframe
    if (!supportsTimeframe(info,tf)) throw new Error(cw('unsupportedTimeframe',{symbol:info.name,timeframe:tf}))
    if(isTickPeriod(tf))return this.state.ticks.load(info.id,tf,range as TickRange)
    const key = JSON.stringify([info.id,tf,range])
    if (this.inFlight.has(key)) return this.inFlight.get(key)!
    const run = this.loadRange(info,tf,range)
    this.inFlight.set(key,run)
    try { return await run } finally { this.inFlight.delete(key) }
  }
  private fixedStep(info:ChartSymbol,tf:string) {
    if(!['spot','usdm','coinm'].includes(info.market)||info.session&&info.session!=='24x7'||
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
      while(count>0&&cursor>=0&&!invalid&&!this.state.closed&&!signal?.aborted){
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
    if(this.state.closed||signal?.aborted)return []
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
  private async loadPreview(first: ChartPreview, onBatch: (bars: OHLCV[]) => void, signal?: AbortSignal) {
    const { symbol, timeframe, limit, cached } = first
    const key = JSON.stringify([symbol, timeframe])
    const active = () => !this.state.closed && !signal?.aborted && this.directory.preview === first
    if (!active()) return []
    if (cached?.bars.length) {
      this.state.series.merge(key, cached.bars.slice(-limit), marketResponseOrder(cached) ?? 0, cached.observed_at ?? undefined)
    }
    const previous = this.state.series.read(key, limit)
    if (previous.length) onBatch(previous)
    try {
      const page = await first.load()
      if (!active()) return []
      if (incompletePage(page, true)) throw new Error(cw('loadFailed'))
      // Vela may still ask for the previous market's session as it completes a switch.
      this.directory.catalog = [page.symbol, ...this.directory.catalog.filter(item => item.id !== symbol)]
      this.state.series.merge(key, page.bars, marketResponseOrder(page), page.observed_at ?? undefined)
      const rows = this.state.series.read(key, limit)
      if (rows.length) this.state.rememberBar(key, rows[rows.length - 1]!)
      this.state.historyErrors.delete(key)
      this.directory.preview = undefined
      return rows
    } catch (error) {
      if (!active()) return []
      this.state.historyFailed(key, error)
      throw error
    }
  }
  async getBarsProgressive(ticker:string,timeframe:string,range:BarRange,onBatch:(bars:OHLCV[])=>void,opts?:{signal?:AbortSignal}) {
    const tf=timeframes[timeframe]??timeframe
    const first = this.directory.preview
    if (first && first.symbol === fromVela(ticker) && first.timeframe === tf &&
        range.from === undefined && range.to === undefined && range.limit === first.limit) {
      return this.loadPreview(first, onBatch, opts?.signal)
    }
    const info=await this.directory.resolve(ticker)
    if(!supportsTimeframe(info,tf))throw new Error(cw('unsupportedTimeframe',{symbol:info.name,timeframe:tf}))
    if(isTickPeriod(tf))return this.state.ticks.load(info.id,tf,range as TickRange,opts?.signal,onBatch)
    if (range.from !== undefined || range.to !== undefined && range.to < Date.now() - 2000)
      return this.load(info,tf,range,opts?.signal,onBatch)
    const target = range.limit ?? 1000, end = range.to ?? Date.now()
    // On continuous markets the default chart fits in a single response.
    // Use the same request for hover, switch and preload, including in-flight reads.
    const step = this.fixedStep(info,tf)
    const key = JSON.stringify([info.id, tf]), previewCount = Math.min(target, step ? 1000 : 200)
    const query = { symbol: info.id, timeframe: tf, end, limit: previewCount }
    if (!this.state.series.read(key).length) {
      const preview = chartApi.cachedBars?.(query)
      if (preview?.bars.length) this.state.series.merge(key, preview.bars, marketResponseOrder(preview) ?? 0, preview.observed_at ?? undefined)
    }
    const snapshot = () => this.state.series.read(key, target)
    const cached = snapshot()
    if (cached.length && !opts?.signal?.aborted) onBatch(cached)
    if (opts?.signal?.aborted || this.state.closed) return cached
    const head = await this.load(info,tf,cached.length
      ? { from: cached[cached.length - 1]!.time, to: end }
      : { ...range, to: end, limit: previewCount },opts?.signal)
    if (opts?.signal?.aborted || this.state.closed) return snapshot()
    this.state.series.merge(key, head, this.state.orderOf, this.state.observationOf)
    let current = snapshot()
    if (!current.length) return current
    onBatch(current)
    if (!cached.length && head.length < previewCount) this.state.series.markExhausted(key)
    if (current.length < target && !this.state.series.exhausted(key)) {
      const remaining = target - current.length
      const to = current[0]!.time - 1
      const older = step && remaining > 1000
        ? await this.historyPages(info,tf,to,remaining,step,undefined,opts?.signal)
        : await this.load(info,tf,{ to, limit: remaining },opts?.signal, bars => {
          if (!opts?.signal?.aborted && !this.state.closed) { this.state.series.merge(key, bars, this.state.orderOf, this.state.observationOf); onBatch(snapshot()) }
        })
      if (!opts?.signal?.aborted && !this.state.closed) {
        this.state.series.merge(key, older, this.state.orderOf, this.state.observationOf)
        if (older.length < remaining) this.state.series.markExhausted(key)
        if (step && remaining > 1000) onBatch(snapshot())
      }
    }
    return snapshot()
  }
  async load(info:ChartSymbol,tf:string,range:BarRange,signal?:AbortSignal,onBatch?:(bars:OHLCV[])=>void):Promise<OHLCV[]> {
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
      while (collected.length < target && !this.state.closed && !abort.signal.aborted) {
        const query:Record<string,string|number> = {symbol:info.id,timeframe:tf,end,limit:Math.min(target-collected.length,1000)}
        if (start!==undefined) query.start = start
        const requestedOrder = nextMarketOrder()
        const result = await chartApi.bars(query,abort.signal)
        // Some transports finish even after abort. Never publish their metadata or advance the cursor.
        if (abort.signal.aborted || this.state.closed) break
        if (incompletePage(result, !forward)) throw new Error(cw('loadFailed'))
        const responseOrder = marketResponseOrder(result) ?? requestedOrder
        for (const bar of result.bars) {
          this.state.barOrders.set(bar, responseOrder)
          if (result.observed_at != null) this.state.barObservations.set(bar, result.observed_at)
        }
        // A page's historical close-only flag must not mutate the catalog's
        // capability or the user's active price style during a history load.
        const { close_only: _pageCloseOnly, ...symbol } = result.symbol
        Object.assign(info,symbol)
        if (!result.bars.length) break
        collected.push(...result.bars)
        if(!forward)onBatch?.([...collected].sort((a,b)=>a.time-b.time))
        // A stock-token page may stop at a rejected candle. Do not request it
        // again or merge older prices from the other side of that boundary.
        if (!forward && result.symbol.metadata?.stock_token) {
          const historyKey = JSON.stringify([info.id, tf])
          const first = result.bars[0]!.time
          if (result.symbol.metadata.truncated_history === tf) {
            this.trimmedStarts.set(historyKey, first)
            break
          }
          if (first < (this.trimmedStarts.get(historyKey) ?? 0)) this.trimmedStarts.delete(historyKey)
        }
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
      if (!this.state.repairs.has(key) && !abort.signal.aborted && !this.state.closed) {
        this.state.historyRecovered(key)
        if (result.length) this.state.rememberBar(key, result[result.length - 1]!)
      }
      return result
    } catch(error) {
      if(abort.signal.aborted)return collected.sort((a,b)=>a.time-b.time)
      this.state.historyFailed(JSON.stringify([info.id, tf]), error)
      throw error
    } finally { this.requests.delete(abort);signal?.removeEventListener('abort',stop) }
  }
}
