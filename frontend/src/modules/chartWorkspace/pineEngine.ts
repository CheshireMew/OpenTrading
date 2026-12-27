import type { ScriptingEngine, PreparedScript, ExecutionRequest, ExecutionHandlers, ExecutionSession } from '@luxalgo/vela/plugin'
import { toRaw } from 'vue'
import PineWorker from './pine.worker?worker'
import { checkPine, pineError, PINE_ENGINE_VERSION } from './pineCompatibility.mjs'
import {chartApi,type ChartSymbol,type ChartBar} from './api'
import {capturePineLibraries,pineLibraryCatalog,rememberPineLibraries,rememberedPineLibraries,type PineLibrarySources} from './pineLibraryCatalog'
import { cw,messageText } from './locale'
import { fromVela, velaSymbol } from './marketIdentity'
import { pineReplaySymbol, resolveReplaySymbol, loadReplaySeries } from './replaySeries'
import {isPriceChart} from './priceChartTypes'
import type {PriceChartOptions} from './priceCharts.mjs'
import {chartSeriesBars,chartSeriesForStyle} from './chartSeriesContext.mjs'
import {backendTimeframe,isTickTimeframe,periodDuration} from './intervals.mjs'
import {loadPineTickBars,type PineTickRange} from './tickData.mjs'
import {sharedMarketStream} from './marketStream'
import {PineBarSender,PinePlotTransfer} from './pineTransfer'

type Prepared = PreparedScript & { token:{source:string;instanceId:string;libraries:PineLibrarySources} }
type SourceBar=ExecutionRequest['bars'][number]&{closeTime?:number;closed?:boolean}
export function readPineMetadata(source:string,libraries:PineLibrarySources={}):{result:Promise<{kind:string;inputs:any[];props:Record<string,any>}>;cancel:()=>void} {
  const worker=new PineWorker()
  let stop:()=>void=()=>{}
  const result=new Promise<{kind:string;inputs:any[];props:Record<string,any>}>((resolve,reject)=>{
    const timer=setTimeout(()=>{stop();reject(new Error(cw('parseTimeout')))},60000)
    stop=()=>{clearTimeout(timer);worker.terminate()}
    worker.onerror=e=>{stop();reject(new Error(e.message))}
    worker.onmessage=({data})=>{if(data.type==='metadata'){stop();resolve(data)}else if(data.type==='error'){stop();reject(pineError(data))}}
    worker.postMessage({type:'metadata',source,libraries})
  })
  return {result,cancel:stop}
}
class WorkerSession {
  worker=new PineWorker()
  private barSender=new PineBarSender()
  private plots=new PinePlotTransfer()
  stopped=false
  readonly abort=new AbortController()
  private timer:ReturnType<typeof setTimeout>|undefined
  private rejectPrepare:((error:Error)=>void)|undefined
  private contextId=0
  private contexts=new Map<number,(value:any)=>void>()
  private tickBusy=false
  private fetching=0
  private sources=new Map<string,()=>void>()
  private liveBars=new Map<string,Map<number,{bar:SourceBar;at:number}>>()
  onSource?:(update?:{key:string;time:number;closeTime?:number;closed?:boolean;changed:boolean})=>void
  followSource(symbol:string,timeframe:string){
    const key=JSON.stringify([symbol,timeframe])
    if(this.sources.has(key))return
    this.sources.set(key,sharedMarketStream.subscribe(symbol,timeframe,{
      bar:message=>{
        const bar=message.bar as SourceBar
        let rows=this.liveBars.get(key)
        if(!rows){rows=new Map();this.liveBars.set(key,rows)}
        const previous=rows.get(bar.time)?.bar
        const changed=!previous||Object.keys(previous).length!==Object.keys(bar).length||
          (Object.keys(bar) as (keyof SourceBar)[]).some(field=>!Object.is(previous[field],bar[field]))
        rows.set(bar.time,{bar:{...bar},at:Date.now()})
        while(rows.size>256)rows.delete(rows.keys().next().value!)
        this.onSource?.({key,time:bar.time,closeTime:bar.closeTime,closed:bar.closed,changed})
      },status(){},reset:()=>{this.liveBars.delete(key);this.onSource?.()},
    }))
  }
  mergeSource(symbol:string,timeframe:string,bars:ExecutionRequest['bars'],range:{from?:number;to?:number;limit?:number},started:number){
    const live=this.liveBars.get(JSON.stringify([symbol,timeframe]))
    if(!live?.size)return bars
    const rows=new Map<number,SourceBar>(bars.map(bar=>[bar.time,bar]))
    for(const {bar,at} of live.values()){
      if(range.from!=null&&bar.time<range.from||range.to!=null&&bar.time>range.to)continue
      const fetched=rows.get(bar.time),volume=Number(bar.volume),fetchedVolume=Number(fetched?.volume)
      const comparable=Number.isFinite(volume)&&Number.isFinite(fetchedVolume)
      // Candle volume accumulates. A cached REST response with less volume
      // cannot replace a newer stream observation, even after a slow refresh.
      const newerVolume=comparable&&volume>fetchedVolume,olderVolume=comparable&&volume<fetchedVolume
      const finalized=fetched?.closed===true&&bar.closed!==true
      if(!fetched||!finalized&&(bar.closed===true&&fetched.closed!==true||newerVolume||!olderVolume&&(at>=started||Date.now()-at<2000)))rows.set(bar.time,bar)
    }
    const result=[...rows.values()].sort((a,b)=>a.time-b.time)
    return range.from==null&&range.limit?result.slice(-range.limit):result
  }
  private tickQueue=new Map<string,unknown>()
  replayPending=0
  private idleWaiters=new Set<()=>void>()
  expectReplay(){if(!this.stopped)this.replayPending++}
  settled(){return !this.stopped&&this.replayPending?new Promise<void>(resolve=>this.idleWaiters.add(resolve)):Promise.resolve()}
  private releaseReplay(){if(this.replayPending>0)this.replayPending--;if(!this.replayPending){for(const resolve of this.idleWaiters)resolve();this.idleWaiters.clear()}else this.arm()}
  handlers?:ExecutionHandlers
  request?:ExecutionRequest
  constructor(){this.worker.onerror=e=>this.fail(new Error(e.message));this.worker.onmessage=async({data})=>{
    if(this.stopped)return
    if(data.type==='model'){this.done();this.handlers?.onModel(this.plots.unpack(data.model,data.prefixes))}
    else if(data.type==='error')this.fail(pineError(data))
    else if(data.type==='warning'){
      if(/not (implemented|supported)|unsupported/i.test(data.warning.message))this.fail(new Error(cw('unsupportedFunction',{detail:data.warning.message})))
      else this.handlers?.onWarning?.(data.warning)
    }
    else if(data.type==='alert')this.handlers?.onAlert?.(data.alert)
    else if(data.type==='done'){
      this.done();this.handlers?.onDone?.();this.releaseReplay();this.tickBusy=false
      const next=this.tickQueue.entries().next().value
      if(next){this.tickQueue.delete(next[0]);this.post(next[1])}
    }
    else if(data.type==='context'){this.contexts.get(data.id)?.(data.value);this.contexts.delete(data.id)}
    else if(data.type==='fetch'){
      this.fetching++;this.done()
      try{
        if(!this.request?.fetchSeries)throw new Error(cw('noMultiframe'))
        const [symbol,timeframe,range]=data.args
        const bars=await this.request.fetchSeries(symbol,timeframe,range)
        if(!this.stopped)this.post({type:'fetchResult',id:data.id,...this.barSender.pack(bars)})
      }
      catch(e){const error=e as {message?:string;status?:number;invalidSymbol?:boolean};this.post({type:'fetchResult',id:data.id,error:error.message??String(e),status:error.status,invalidSymbol:error.invalidSymbol})}
      finally{this.fetching--;this.arm()}
    }
  }}
  post(message:unknown){
    if(this.stopped)return
    const value=message as {type:string}
    if(isTickTimeframe(this.request?.market.timeframe)&&['execute','bars','update','range'].includes(value.type)){
      if(this.tickBusy){this.tickQueue.delete(value.type);this.tickQueue.set(value.type,message);return}
      this.tickBusy=true;this.arm()
    }
    this.worker.postMessage(message)
  }
  arm(){if(this.timer||this.fetching||this.stopped)return;this.timer=setTimeout(()=>this.fail(new Error(cw('computeTimeout'))),60000)}
  done(){clearTimeout(this.timer);this.timer=undefined}
  fail(error:Error){error.message=messageText(error.message);this.rejectPrepare?.(error);this.handlers?.onError?.(error);this.stop()}
  prepare(source:string,instanceId:string,libraries:PineLibrarySources={}):Promise<PreparedScript>{this.arm();return new Promise((resolve,reject)=>{
    this.rejectPrepare=reject
    const listener=({data}:MessageEvent)=>{if(data.type!=='prepared')return;this.worker.removeEventListener('message',listener);this.done();this.rejectPrepare=undefined;if(data.version!==PINE_ENGINE_VERSION){reject(new Error(cw('versionMismatch')));this.stop();return}resolve(data.prepared)}
    this.worker.addEventListener('message',listener);this.post({type:'prepare',source,instanceId,libraries})
  })}
  stop(){if(this.stopped)return;this.stopped=true;this.abort.abort();for(const release of this.sources.values())release();this.sources.clear();this.liveBars.clear();this.onSource=undefined;this.done();this.tickQueue.clear();this.worker.terminate();for(const done of this.contexts.values())done(null);this.contexts.clear();this.replayPending=0;this.releaseReplay()}
  context(select:unknown){return new Promise<any>(resolve=>{if(this.stopped){resolve(null);return}const id=++this.contextId;this.contexts.set(id,resolve);this.post({type:'context',id,select})})}
}

export class OpenTradingPineEngine implements ScriptingEngine {
  constructor(private catalog:()=>ChartSymbol[]=()=>[], private clock:()=>number|undefined=()=>undefined){}
  readonly language='pine'
  readonly capabilities={streaming:true,visibleRange:true,inputs:true,props:true}
  private sessions=new Set<WorkerSession>()
  // Vela passes the same token from prepare to the first execute. Each
  // subsequent execution (or a restored token) needs its own clean runtime.
  private preparedWorkers=new Map<Prepared['token'],{worker:WorkerSession;script:PreparedScript;expiry:ReturnType<typeof setTimeout>}>()
  async prepare(source:string,instanceId:string):Promise<PreparedScript>{
    const known=rememberedPineLibraries(instanceId,source)
    const libraries=known??(/\bimport\b/.test(source)
      ?capturePineLibraries(source,pineLibraryCatalog(await chartApi.documents('scripts'))):{})
    checkPine(source,libraries);rememberPineLibraries(instanceId,source,libraries)
    const worker=new WorkerSession();this.sessions.add(worker)
    try{
      const script=await worker.prepare(source,instanceId,libraries)
      const token={source,instanceId,libraries}
      // A discarded edit or an initially hidden indicator may never execute.
      const expiry=setTimeout(()=>{
        this.preparedWorkers.delete(token);worker.stop();this.sessions.delete(worker)
      },10000)
      this.preparedWorkers.set(token,{worker,script,expiry})
      return {...script,reactsToViewport:true,token}
    }catch(error){worker.stop();this.sessions.delete(worker);throw error}
  }
  execute(request:ExecutionRequest,handlers:ExecutionHandlers):ExecutionSession{
    const replaying = /^replay\d*:/.test(request.market.symbol)
    const primary = this.catalog().find(info => info.id === fromVela(request.market.symbol))
    const clock = () => replaying ? this.clock() : undefined
    const sourceStyle=request.market.chartStyle,priceSettings=(request.market as ExecutionRequest['market']&{chartTypeSettings?:PriceChartOptions}).chartTypeSettings
    const prepared=request.prepared as Prepared
    const cached=this.preparedWorkers.get(prepared.token)
    if(cached){clearTimeout(cached.expiry);this.preparedWorkers.delete(prepared.token)}
    const reuse=cached&&!cached.worker.stopped?cached:undefined
    if(cached&&!reuse)this.sessions.delete(cached.worker)
    const originalFetch = request.fetchSeries,worker=reuse?.worker??new WorkerSession()
    request = { ...request, fetchSeries: originalFetch ? async (symbol, timeframe, range) => {
      const cutoff = clock()
      if (!primary) return originalFetch(symbol, timeframe, range)
      const info = resolveReplaySymbol(symbol, this.catalog(), primary)
      if (!info) throw Object.assign(new Error(cw('symbolUnavailable', {symbol})),{invalidSymbol:true})
      const modifier=symbol.split(';')[1],priceChart=isPriceChart(modifier)
      if((range as typeof range&{footprint?:boolean}).footprint&&!isTickTimeframe(backendTimeframe(timeframe))){
        const tf=backendTimeframe(timeframe),rows:ChartBar[]=[]
        const end=Math.min(range.to??Date.now(),cutoff??Infinity),limit=range.limit??200000
        let cursor=range.from??Math.max(0,end-limit*periodDuration(tf))
        worker.followSource(info.id,tf)
        while(cursor<=end&&rows.length<limit){
          const page=await (cutoff===undefined?chartApi.bars:chartApi.replayBars)({symbol:info.id,timeframe:tf,start:cursor,end,limit:Math.min(1000,limit-rows.length)},worker.abort.signal)
          if(page.symbol.id!==info.id||backendTimeframe(page.timeframe)!==tf)throw Error('footprintInvalidSource')
          const next=page.bars.filter(bar=>bar.time>=cursor&&bar.time<=end&&(cutoff===undefined||bar.closeTime<=cutoff))
          if(!next.length)break
          rows.push(...next);const close=next[next.length-1]!.closeTime;if(close<=cursor)throw Error('footprintSourceGap');cursor=close
          if(next.length<1000)break
        }
        return rows
      }
      if(isTickTimeframe(backendTimeframe(timeframe))){
        worker.followSource(info.id,backendTimeframe(timeframe))
        const rows=await loadPineTickBars(chartApi.tickBars,info.id,backendTimeframe(timeframe),range as PineTickRange,worker.abort.signal)
        return chartSeriesBars(rows,chartSeriesForStyle(modifier,modifier===sourceStyle?priceSettings:undefined),info,backendTimeframe(timeframe))
      }
      const tf=backendTimeframe(timeframe),streaming=cutoff===undefined&&(!modifier||modifier==='standard')
      if(streaming&&(info.id!==primary.id||tf!==backendTimeframe(request.market.timeframe)))worker.followSource(info.id,tf)
      const minutePage=(range as typeof range & {minutePage?:'closed'|'bars'}).minutePage
      if(minutePage&&(streaming||cutoff!=null&&!modifier)&&tf==='1m'&&info.exchange==='binance'&&['spot','usdm'].includes(info.market)
        &&range.from!=null&&range.to!=null&&range.limit!=null){
        const end=Math.min(range.to+1,cutoff==null?Infinity:Math.floor(cutoff/60000)*60000)
        if(end<=range.from)return []
        const started=Date.now()
        const page=minutePage==='closed'||cutoff!=null
          ?await chartApi.minuteHistory({symbol:info.id,start:range.from,end},worker.abort.signal)
          :await chartApi.bars({symbol:info.id,timeframe:tf,start:range.from,end:range.to,limit:range.limit},worker.abort.signal)
        if(page.symbol.id!==info.id||page.timeframe!==tf)throw Error('分钟行情品种或周期不匹配')
        if(cutoff!=null)return page.bars.filter(bar=>bar.closed&&bar.closeTime<=end)
        return worker.mergeSource(info.id,tf,page.bars,range,started)
      }
      const started=Date.now(),loaded=cutoff===undefined?await originalFetch(velaSymbol(info.id)+(!priceChart&&modifier?';'+modifier:''),timeframe,range):await loadReplaySeries(info,timeframe,range,cutoff)
      const rows=streaming?worker.mergeSource(info.id,tf,loaded,range,started):loaded
      if(!priceChart)return rows
      return chartSeriesBars(rows as Parameters<typeof chartSeriesBars>[0],chartSeriesForStyle(modifier,modifier===sourceStyle?priceSettings:undefined),info,backendTimeframe(timeframe))
    } : undefined }
    worker.request=request;worker.handlers=handlers;this.sessions.add(worker)
    if(replaying)worker.expectReplay()
    let ready=false
    let sentTail=request.bars[request.bars.length-1]?.time
    const waiting:unknown[]=[]
    const tick=isTickTimeframe(request.market.timeframe)
    const post=(value:unknown)=>{
      if(replaying)worker.expectReplay()
      if(ready)worker.post(value)
      else{
        if(tick){const type=(value as {type:string}).type,index=waiting.findIndex(item=>(item as {type:string}).type===type);if(index>=0)waiting.splice(index,1)}
        waiting.push(value)
      }
    }
    if(!replaying)worker.onSource=source=>{worker.arm();post({type:'bars',bars:[],full:false,source:source??{reset:true}})}
    const preparation=reuse?Promise.resolve(reuse.script):worker.prepare(prepared.token.source,prepared.token.instanceId,prepared.token.libraries??{})
    void preparation.then(p=>{
      if(worker.stopped)return
      const {getBars,fetchSeries,...plain}=request
      if (primary) plain.market = { ...plain.market, symbol: pineReplaySymbol(primary),
        symbolInfo: { ...plain.market.symbolInfo, ticker: primary.symbol, tickerid: pineReplaySymbol(primary) } }
      if(isPriceChart(plain.market.chartStyle))plain.market={...plain.market,symbol:plain.market.symbol+';'+plain.market.chartStyle,symbolInfo:{...plain.market.symbolInfo,ticker:plain.market.symbolInfo?.ticker??plain.market.symbol,tickerid:plain.market.symbol+';'+plain.market.chartStyle}}
      // Catalog metadata can contain nested Vue proxies (custom intervals,
      // session calendars). Workers must receive the plain metadata snapshot.
      if(plain.market.symbolInfo)plain.market={...plain.market,symbolInfo:JSON.parse(JSON.stringify(plain.market.symbolInfo))}
      if(replaying) { plain.mode='static';plain.historyState='complete' }
      // Brick/column count can grow, shrink or retract on a source tick. A
      // timestamp-keyed Pine stream cannot preserve those bars; execute its
      // full ordered input, retaining real bar times and stable bar_index.
      if(isPriceChart(plain.market.chartStyle))plain.mode='static'
      if(tick){plain.mode='static';plain.historyState='complete'}
      // Avoid walking thousands of Vue proxies and cloning the parsed
      // catalog again on the UI thread for each indicator and market switch.
      const catalogJson=JSON.stringify(toRaw(this.catalog()))
      worker.arm();worker.post({type:'execute',clock:clock(),catalogJson,fetchSeriesAvailable:!!fetchSeries,request:{...plain,prepared:p}});ready=true
      for(const item of waiting)worker.post(item)
    }).catch(error=>{handlers.onError?.(error);worker.stop();this.sessions.delete(worker)})
    return {
      stop:()=>{worker.stop();this.sessions.delete(worker)},
      update:(inputs,props)=>{worker.arm();post({type:'update',inputs,props})},
      // Vela already waits for the gesture to settle before notifying us.
      setVisibleRange:range=>post({type:'range',range}),
      notifyBars:reason=>{
        if(reason==='backfill'&&!tick)return
        const bars=request.getBars?.()??request.bars
        if(!bars.length)return
        // Window resume can deliver several closed candles together. Include
        // every unseen bar, rather than dropping the gap to the last two.
        let previous=bars.length-1
        while(previous>=0&&bars[previous]!.time!==sentTail)previous--
        const full=tick||reason==='complete'||previous<0
        const update=full?bars:bars.slice(Math.max(0,previous-1))
        sentTail=bars[bars.length-1]!.time
        worker.arm();post({type:'bars',clock:clock(),bars:update,reason:full?'complete':reason,full})
      },
      getContext:select=>worker.context(select),
    }
  }
  async settled(){await Promise.all([...this.sessions].map(session=>session.settled()))}
  terminate(){
    for(const {expiry} of this.preparedWorkers.values())clearTimeout(expiry)
    this.preparedWorkers.clear()
    for(const session of this.sessions)session.stop()
    this.sessions.clear()
  }
}
