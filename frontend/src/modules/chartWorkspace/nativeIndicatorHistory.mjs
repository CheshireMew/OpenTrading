import {getNativeIndicator,nativeIndicatorTypes,registerNativeIndicator} from '@luxalgo/vela/plugin'
import {indicatorHistoryWindow,historyIndex,sameHistoryBar,INDICATOR_RIGHT_PADDING} from './indicatorHistory.mjs'
import {isTickTimeframe} from './intervals.mjs'
import {chartSeriesBars} from './chartSeriesContext.mjs'

const wrapped=Symbol.for('opentrading.nativeIndicatorHistory')
export function nativeHistoryWarmup(type,inputs){
  const lengths=Object.entries(inputs).filter(([key,value])=>/length|period|lookback|fast|slow|signal|smooth|leftbars|rightbars/i.test(key)&&Number.isFinite(value)).map(([,value])=>Math.max(0,Number(value)))
  let length=lengths.reduce((sum,value)=>sum+value,0)
  try{for(const line of JSON.parse(String(inputs.additionalLines??'[]')))if(Number.isFinite(line.length))length=Math.max(length,line.length)}catch{}
  if(/ema|rsi|atr|macd|directional|supertrend|tsi|rma/.test(type))length*=10
  return Math.ceil(length+Math.abs(Number(inputs.offset)||0))
}

export function withNativeIndicatorHistory(original){
  if(original[wrapped]||original.reactsToViewport)return original
  return {...original,[wrapped]:true,reactsToViewport:true,create(){
    let context,inputs={},range,active,live,stopped=false,suspended=false,pending,generation=0,viewportTimer
    let style,rawPrefix=[],prefix=[],exhausted,retryTimer,failures=0
    const entries=new Set()
    const discard=entry=>{
      if(!entry)return
      entries.delete(entry)
      if(active===entry)active=undefined
      if(live===entry)live=undefined
      entry.instance.stop()
    }
    const clearWindows=()=>{for(const entry of entries)discard(entry)}
    const resetRetry=()=>{
      clearTimeout(retryTimer);retryTimer=undefined;failures=0
    }
    const projectPrefix=()=>{
      prefix=style==='heikinashi'?chartSeriesBars(rawPrefix,{type:style},null,context.timeframe):rawPrefix
    }
    // A provider may revise the same object in place. Retain the values the
    // indicator actually consumed, including its off-screen dependency bars.
    const snapshot=rows=>rows.map(row=>({...row}))
    const matches=(entry,rows,start)=>entry.rows.every((row,i)=>sameHistoryBar(row,rows[start+i]))
    const publish=entry=>{
      if(stopped||suspended||active!==entry)return
      // The renderer patches series objects in place. Keep cached windows owned
      // by this instance so visiting another window cannot replace their points.
      if(entry.output)context.emit(structuredClone(entry.output))
      if(entry.payload!==undefined)context.pushData(entry.payload)
    }
    const make=plan=>{
      const entry={rows:snapshot(plan.rows),capacity:plan.rows.length,live:plan.live,instance:original.create(),output:null,payload:undefined,paused:false}
      if(entry.live){discard(live);live=entry}
      entries.add(entry);active=entry
      entry.instance.start({...context,live:context.live&&entry.live,bars:()=>entry.rows,
        emit:output=>{entry.output={...output,anchorTime:entry.rows[0]?.time};publish(entry)},pushData:payload=>{entry.payload=payload;publish(entry)},
        setStatus:status=>{if(active===entry&&!suspended)context.setStatus(status)},
      },inputs)
      for(const old of entries)if(entries.size>3&&old!==active&&old!==live)discard(old)
    }
    const requestSeed=(first,missing)=>{
      if(!missing||pending||retryTimer||exhausted===first||!String(context.symbol).startsWith('opentrading:'))return
      const resolved=context.data?.resolve?.(context.symbol),provider=resolved&&context.data.providerInstance(resolved.provider)
      if(!provider || provider.supplementIndicatorHistory === false)return
      const token=generation
      const fetchSeed=async()=>provider.getBars(context.symbol,context.timeframe,{to:first-1,limit:missing})
      pending=fetchSeed().then(earlier=>{
        if(stopped||token!==generation)return
        resetRetry()
        const before=earlier.filter(row=>row.time<first)
        if(!before.length){exhausted=first;return}
        rawPrefix=[...new Map([...before,...rawPrefix].map(row=>[row.time,row])).values()].sort((a,b)=>a.time-b.time)
        projectPrefix()
        // No provisional window can claim a complete seed after a prepend.
        clearWindows()
      }).catch(()=>{
        if(stopped||token!==generation)return
        // The provider reports the failure. Do not record it as end of data
        // or retry on every tick. After three retries wait for fresh activity.
        const attempt=++failures
        retryTimer=setTimeout(()=>{
          retryTimer=undefined
          if(attempt<=3)sync()
        },Math.min(30000,1000*2**Math.min(attempt-1,5)))
      }).finally(()=>{if(token===generation){pending=undefined;sync()}})
    }
    const updateLive=(rows,plan)=>{
      if(!live)return
      const entry=live
      let start=historyIndex(rows,entry.rows[0].time)
      if(start===rows.length){discard(entry);return}
      if(plan.live)entry.capacity=plan.rows.length
      // Keep one right-hand buffer for advancing candles, even while the
      // viewport is parked in the past. Never materialize the whole backlog.
      if(rows.length-start>entry.capacity+INDICATOR_RIGHT_PADDING)
        start=rows.length-entry.capacity
      if(rows.length-start===entry.rows.length&&matches(entry,rows,start))return
      entry.rows=snapshot(rows.slice(start))
      entry.instance.onBars()
    }
    const sync=()=>{
      if(!context||stopped||suspended)return
      const canonical=context.bars()
      if(!canonical.length){clearWindows();return}
      const nextStyle=isTickTimeframe(context.timeframe)||canonical.some(row=>row.key)?'logical':
        Number.isFinite(canonical[0].rawOpen)?'heikinashi':'candles'
      if(style!==nextStyle){
        clearWindows();style=nextStyle;projectPrefix()
      }
      if(style==='logical'){
        if(!active)make({rows:canonical,live:true})
        else{active.rows=canonical;active.instance.onBars()}
        return
      }
      const rows=prefix.length?[...prefix.filter(row=>row.time<canonical[0].time),...canonical]:canonical
      const warmup=nativeHistoryWarmup(original.type,inputs),plan=indicatorHistoryWindow(rows,range,warmup)
      if(!range)range={left:plan.left,right:plan.right}
      requestSeed(rows[0].time,plan.missing)
      updateLive(rows,plan)
      const needed=rows[Math.max(0,plan.first-warmup)].time
      for(const entry of [...entries].reverse()){
        if(entry.live!==plan.live||entry.rows[0].time>needed||entry.rows.at(-1).time<rows[plan.last].time)continue
        if(!entry.live&&!matches(entry,rows,historyIndex(rows,entry.rows[0].time))){
          discard(entry);continue
        }
        const changed=active!==entry
        active=entry;entries.delete(entry);entries.add(entry)
        if(changed){
          if(entry.paused){entry.paused=false;entry.instance.resume()}
          else publish(entry)
        }
        return
      }
      make(plan)
    }
    return {
      start(ctx,values){context=ctx;inputs={...values};sync()},
      onBars:sync,
      onViewport(next){range={left:next.from,right:next.to};clearTimeout(viewportTimer);viewportTimer=setTimeout(sync,120)},
      setInputs(values){inputs={...inputs,...values};generation++;pending=undefined;resetRetry();clearWindows();sync()},
      suspend(){suspended=true;for(const entry of entries){entry.paused=true;entry.instance.suspend()}},
      resume(){suspended=false;resetRetry();sync();if(active?.paused){active.paused=false;active.instance.resume()}},
      stop(){stopped=true;generation++;clearTimeout(viewportTimer);resetRetry();clearWindows();rawPrefix=[];prefix=[]},
    }
  }}
}

export function registerNativeIndicatorHistory(){
  for(const type of nativeIndicatorTypes()){
    const original=getNativeIndicator(type),next=original&&withNativeIndicatorHistory(original)
    if(next&&next!==original)registerNativeIndicator(next)
  }
}
