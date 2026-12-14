// Host compatibility extension for the pinned PineTS 0.9.34 runtime.
// Preserve scoped varip bindings across rollback, and restore ordinary mutable
// Pine collections and fields in place. Stored Pine source stays unchanged; supported
// imports are linked only while compiling or scanning their metadata.
import { PineTS, Indicator } from 'pinets'
import { codeOnly, linkPine } from './pineCompatibility.mjs'
import {withPineLibraryScope} from './pineLibraries.mjs'
import {periodEnd,periodStart,periodDuration,velaTimeframe,isTickTimeframe} from './intervals.mjs'
import { installPineBrokerCompat } from './pineBrokerCompat.mjs'
import { installPineCurrencyCompat, preparePineCurrency } from './pineCurrencyCompat.mjs'
import { installPineDataCompat } from './pineDataCompat.mjs'
import { installPineSeedCompat } from './pineSeedCompat.mjs'
import {pineVaripKeys,retainPineVarip,capturePineObjects,restorePineObjects,lowerPineVaripFields,bindPineVaripFields} from './pineVaripCompat.mjs'
import {runPineWindow} from './pineChartTail.mjs'
import {installMomentumMinutes} from './momentumMinutes.mjs'
import {installPineTickRequests} from './pineTickRequests.mjs'
import {installPineFootprintCompat,installPineFootprintCompiler} from './pineFootprintCompat.mjs'
import {installPineTaCompat,capturePineTaState,restorePineTaState} from './pineTaCompat.mjs'
import {installPineRiskCompiler} from './pineRiskAst.mjs'
export const PINE_ADAPTER_VERSION='opentrading-27'
let primaryIdentity='',primaryBars=new Map(),primarySequence=[],primaryStyle='standard'
let symbolCatalog=[]
let replayTime
export function setPineReplayTime(time){replayTime=Number.isFinite(time)?time:undefined}
const observationTime=()=>replayTime??Date.now()
export function setPineSymbolCatalog(catalog){symbolCatalog=catalog}
export function setPinePrimaryBars(symbol,timeframe,bars,style='standard'){primaryIdentity=`${symbol}|${timeframe}`;primarySequence=bars;primaryStyle=style;primaryBars=new Map(bars.map(b=>[b.time,b]))}
// In the worker the primary array is updated in place. Only the fallback
// timestamp lookup needs patching until a complete replacement arrives.
export function updatePinePrimaryBar(bar){primaryBars.set(bar.time,bar)}
function closingTime(bar,timeframe){
  if(Number.isFinite(bar?.closeTime))return bar.closeTime
  const open=bar?.openTime??bar?.time
  if(!Number.isFinite(open))return NaN
  return periodEnd(open,timeframe,0,bar?.sessionStart,bar?.sessionEnd)
}
const installed=Symbol.for('opentrading.pinets.0.9.34.compat')
export function installPineRuntimeCompat(){
  installPineRiskCompiler()
  installPineFootprintCompiler()
  // request.* uses this value only to compare interval ranks. Tick counts
  // have their own ordering; this never becomes a timestamp or wall duration.
  globalThis[Symbol.for('opentrading.pine.intervals')]={normalize:velaTimeframe,start:periodStart,duration(value){if(isTickTimeframe(value))return Number(value.slice(0,-1))/1000000;try{return periodDuration(value)}catch{return -1}}}
  globalThis[Symbol.for('opentrading.pine.orderedTicks')]=runPineWindow
  if(Indicator.prototype[installed])return
  const prepare=Indicator.prototype.prepare,restore=PineTS.prototype._restoreVarState,initialize=PineTS.prototype._initializeContext
  const snapshot=PineTS.prototype._snapshotVarState,objectSnapshots=new WeakMap(),taSnapshots=new WeakMap()
  if(typeof restore!=='function')throw new Error('Pine 引擎回滚接口改变，需要重新验证兼容层')
  const preparedObjects=new WeakSet(),keysByContext=new WeakMap(),states=new WeakMap()
  const libraryScopes=new WeakMap()
  const libraryScope=(indicator,source)=>{
    if(typeof source!=='string')return null
    if(!/\bimport\b/.test(codeOnly(source)))return linkPine(source)
    const cached=libraryScopes.get(indicator)
    if(cached?.source===source)return cached.linked
    const linked=linkPine(source);libraryScopes.set(indicator,{source,linked});return linked
  }
  const load=PineTS.prototype.loadMarketData,ready=PineTS.prototype.ready,loadErrors=new WeakMap()
  if(typeof load!=='function'||typeof ready!=='function')throw new Error('Pine 引擎行情加载接口改变，需要重新验证兼容层')
  // Upstream's constructor never rejects its readiness promise on a failed
  // provider fetch. Settle initialization, then surface the original failure
  // through ready() before either the primary or a secondary context executes.
  PineTS.prototype.loadMarketData=async function(...args){
    try{return await load.apply(this,args)}
    catch(error){loadErrors.set(this,error);return []}
  }
  PineTS.prototype.ready=async function(...args){
    const value=await ready.apply(this,args)
    if(loadErrors.has(this))throw loadErrors.get(this)
    return value
  }
  for(const method of ['getInputsMeta','getPropsMeta','getDeclarationType']){
    const read=Indicator.prototype[method]
    Indicator.prototype[method]=function(...args){
      const source=this.source,linked=libraryScope(this,source)
      try {if(typeof source==='string')this.source=lowerPineVaripFields(linked?.source??source).source;return withPineLibraryScope(linked,()=>read.apply(this,args))}
      finally {this.source=source}
    }
  }
  // The Vela adapter invents generic USD metadata for request.security symbols.
  // Use the same verified catalog as the primary feed for every Pine context.
  PineTS.prototype._initializeContext=function(...args){
    const context=initialize.apply(this,args)
    installPineTaCompat(context)
    Object.defineProperty(context.pine.timeframe,'isticks',{configurable:true,get:()=>isTickTimeframe(velaTimeframe(context.timeframe))})
    const intraday=context.pine.timeframe.isintraday
    Object.defineProperty(context.pine.timeframe,'isintraday',{configurable:true,get:()=>isTickTimeframe(velaTimeframe(context.timeframe))||intraday})
    const inSeconds=context.pine.timeframe.in_seconds.bind(context.pine.timeframe),change=context.pine.timeframe.change.bind(context.pine.timeframe)
    context.pine.timeframe.in_seconds=value=>isTickTimeframe(velaTimeframe(value==null?context.timeframe:context.get(value,0)))?NaN:inSeconds(value)
    context.pine.timeframe.change=value=>{
      const target=typeof value==='function'?value():context.get(value,0),tf=velaTimeframe(target||context.timeframe)
      if(!isTickTimeframe(tf))return change(value)
      if(tf!==velaTimeframe(context.timeframe))throw Error('不同逐笔周期需要独立的真实成交序列')
      return context.idx>0
    }
    const chartStyle=()=>primaryIdentity===`${context.tickerId}|${context.timeframe}`?primaryStyle:String(context.tickerId).split(';')[1]??'standard'
    for(const kind of ['renko','range','linebreak','kagi','pnf','heikinashi','standard'])Object.defineProperty(context.pine.chart,'is_'+kind,{configurable:true,get:()=>kind==='standard'?!['renko','range','linebreak','kagi','pnf','heikinashi'].includes(chartStyle()):chartStyle()===kind})
    context.__opentradingRequestIndicator=source=>new Indicator(source,context.inputs)
    if(this.source?.__opentradingSeedFallback)context.__opentradingSeedFallback=this.source.__opentradingSeedFallback
    if(replayTime!==undefined)Object.defineProperty(context.pine,'timenow',{get:observationTime,configurable:true})
    const createLine=context.pine.line.new.bind(context.pine.line)
    context.pine.line.new=(...args)=>{
      const first=context.get(args[0],0),second=context.get(args[1],0)
      if(first&&second&&typeof first==='object'&&typeof second==='object'&&'price' in first&&'price' in second){
        const positional=context.get(args[2],0),options=context.get(args[args.length-1],0)
        const location=typeof positional==='string'?positional:context.get(options?.xloc,0)
        const field=location===context.pine.xloc.bar_time?'time':'index'
        return createLine(first[field],first.price,second[field],second.price,...args.slice(2))
      }
      return createLine(...args)
    }
    if(this.source?.__opentradingSeedSymbol)context.pine.syminfo=this.source.__opentradingSeedSymbol
    else if(symbolCatalog.length){
      const ticker=String(context.tickerId).split(';')[0].replace(/^(?:opentrading|heimdall|replay\d*):/i,'')
      const parts=ticker.split(':'),code=parts.at(-1).replace(/\.P$/,'')
      const equities=symbolCatalog.filter(s=>['stock','etf'].includes(s.market))
      const aliases=equities.filter(s=>s.aliases?.some(alias=>alias.toLowerCase()===ticker.toLowerCase())||parts.length===1&&s.symbol.toLowerCase()===ticker.toLowerCase())
      const info=symbolCatalog.find(s=>s.id===ticker)||(aliases.length===1?aliases[0]:undefined)||symbolCatalog.find(s=>s.symbol===code&&s.exchange.toLowerCase()===(parts.length>1?parts[0].toLowerCase():'binance')&&(ticker.endsWith('.P')?s.market==='usdm':s.market!=='usdm'))
      if(!info)throw new Error(`没有 ${ticker} 的真实品种元数据`)
      context.pine.syminfo={...info.metadata,ticker:info.symbol,tickerid:context.tickerId,prefix:info.exchange,currency:info.currency,timezone:info.timezone,session:info.session,type:({usdm:'futures',index:'index',fx:'forex',commodity:'futures',stock:'stock',etf:'fund'})[info.market]??'crypto',description:info.name}
    }
    installPineBrokerCompat(context)
    installPineCurrencyCompat(context,observationTime,bar=>closingTime(bar,context.timeframe))
    installPineDataCompat(context,observationTime,bar=>closingTime(bar,context.timeframe))
    installPineSeedCompat(context,observationTime,bar=>closingTime(bar,context.timeframe))
    installPineTickRequests(context,observationTime)
    installPineFootprintCompat(context,observationTime,symbolCatalog.find(info=>info.symbol===context.pine.syminfo.ticker&&info.exchange.toLowerCase()===String(context.pine.syminfo.prefix).toLowerCase()&&(String(context.tickerId).includes('.P')?info.market==='usdm':info.market!=='usdm'))??{},()=>replayTime!==undefined)
    installMomentumMinutes(context)
    return context
  }
  Indicator.prototype.prepare=function(...args){
    const originalSource=this.source
    const linked=libraryScope(this,originalSource)
    const lowered=typeof originalSource==='string'?lowerPineVaripFields(linked?.source??originalSource):undefined
    let prepared
    try {
      if(lowered)this.source=lowered.source
      prepared=withPineLibraryScope(linked,()=>{
        const value=prepare.apply(this,args)
        if(linked?.imports.length){this.getInputsMeta();this.getPropsMeta()}
        return value
      })
    } catch(error) {
      if(linked?.imports.length){
        const location=String(error.message).match(/at (\d+):(\d+)/)
        if(location){
          const line=linked.lineMap[Number(location[1])-1]??Number(location[1])
          error.line=line;error.column=Number(location[2])
          error.message=error.message.replace(location[0],`at ${line}:${location[2]}`)
        }
      }
      throw error
    } finally { this.source=originalSource }
    if(preparedObjects.has(prepared)||typeof this.source!=='string')return prepared
    preparedObjects.add(prepared)
    const original=prepared.fn,generated=original.toString(),keys=pineVaripKeys(generated)
    const varipFields=new Map([...(lowered?.fields??[]),...(linked?.varipFields??[])])
    if(/\bvarip\b/.test(codeOnly(lowered?.source??this.source))&&!keys.length)throw new Error('Pine 引擎缺少 varip 作用域标记，请重新应用依赖补丁')
    const owner=this
    const wrap=body=>async function(context){
      context.__opentradingSeedFallback=original
      context.__opentradingSliceRunner=wrap
      await preparePineCurrency(context,owner.prop?.currency)
      keysByContext.set(context,keys)
      let state=states.get(context)
      if(!state){
        state={seen:new Set(),live:new Set(),time:0,confirmed:false,isnew:false}
        states.set(context,state)
        const originalBarstate=context.pine.barstate
        context.pine.barstate={setLive:()=>originalBarstate.setLive(),
          get isfirst(){return context.idx===0},get islast(){return context.idx===context.length-1||(context.__opentradingAlertAfter!=null||context.__opentradingTickLiveFrom!=null)&&state.live.has(state.time)},
          get isnew(){return state.isnew},get isconfirmed(){return state.confirmed},
          get isrealtime(){return state.live.has(state.time)},get ishistory(){return !state.live.has(state.time)},
          get islastconfirmedhistory(){
            if(context.__opentradingTickLiveFrom!=null)return context.idx===context.__opentradingTickLiveFrom-1&&!state.live.has(state.time)
            if(context.__opentradingAlertAfter!=null)return !state.live.has(state.time)&&(context.idx===context.length-1||context.marketData[context.idx+1]?.closed===false||closingTime(context.marketData[context.idx+1],context.timeframe)>context.__opentradingAlertAfter)
            const last=context.marketData[context.length-1],lastClosed=typeof last?.closed==='boolean'?last.closed:closingTime(last,context.timeframe)<=observationTime();return context.idx===context.length-(lastClosed?1:2)&&!state.live.has(state.time)
          },
        }
      }
      const raw=context.marketData[context.idx]
      const ordered=primarySequence[context.idx]
      const bar=typeof raw?.closed==='boolean'||raw?.key?raw:primaryIdentity===`${context.tickerId}|${context.timeframe}`?(ordered?.time===raw?.openTime?ordered:primaryBars.get(raw?.openTime)??raw):raw
      context.__opentradingPriceChart=typeof bar?.key==='string'
      if(context.__opentradingPriceChart)context.__opentradingPrimarySequence=context.marketData
      state.time=bar?.key??bar?.openTime??bar?.time
      state.confirmed=typeof bar?.closed==='boolean'?bar.closed:closingTime(bar,context.timeframe)<=observationTime()
      if(context.__opentradingPriceChart&&!state.confirmed)context.data.closeTime.data[context.data.closeTime.data.length-1]=NaN
      state.isnew=!state.seen.has(state.time)
      if(!state.confirmed||context.__opentradingAlertAfter!=null&&closingTime(bar,context.timeframe)>context.__opentradingAlertAfter||context.__opentradingTickLiveFrom!=null&&context.idx>=context.__opentradingTickLiveFrom)state.live.add(state.time)
      state.seen.add(state.time)
      try{
        const value=await body(context)
        if(context.strategy?.config.process_orders_on_close&&state.confirmed)context.__opentradingBroker?.afterClose(closingTime(bar,context.timeframe))
        return value
      }finally{if(varipFields.size)bindPineVaripFields(context,varipFields,generated)}
    }
    prepared.fn=wrap(original)
    return prepared
  }
  PineTS.prototype._snapshotVarState=function(context){
    const value=snapshot.call(this,context)
    taSnapshots.set(value,capturePineTaState(context))
    if(context.__opentradingOrderedTicks)value.tickPlots=new Map(Object.entries(context.plots).map(([key,plot])=>[key,plot.data?.length??0]))
    objectSnapshots.set(value,capturePineObjects(context));return value
  }
  PineTS.prototype._restoreVarState=function(context,value){
    const {retained,exempt}=retainPineVarip(context,keysByContext.get(context)??[])
    restore.call(this,context,value)
    restorePineTaState(context,taSnapshots.get(value))
    context.__opentradingBroker?.rollback?.()
    if(context.__opentradingOrderedTicks&&value){
      const holders=[context,...(context.lctx?.values?.()??[])],snapshots=[value.main,...(value.lctx??[])]
      for(const [index,holder] of holders.entries())for(const kind of ['var','let','const','params'])for(const key of Object.keys(holder[kind]??{})){
        if(snapshots[index]?.[kind]?.[key])continue
        if(retained.some(item=>item.holder===holder&&item.key===key))holder[kind][key].data.length=value.dataLength+1
        else delete holder[kind][key]
      }
      for(const [key,plot] of Object.entries(context.plots)){
        if(value.tickPlots?.has(key)){if(Array.isArray(plot.data))plot.data.length=value.tickPlots.get(key)}
        else delete context.plots[key]
      }
    }
    restorePineObjects(objectSnapshots.get(value),exempt)
    for(const {holder,key,value:retainedValue} of retained){
      const series=holder.var[key]
      if(series?.data?.length)series.data[series.data.length-1]=retainedValue
    }
  }
  Object.defineProperty(Indicator.prototype,installed,{value:true})
}
