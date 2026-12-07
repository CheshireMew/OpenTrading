import {getNativeIndicator,nativeIndicatorTypes,registerNativeIndicator} from '@luxalgo/vela/plugin'
import {indicatorHistoryWindow,historyIndex,sameHistoryBar} from './indicatorHistory.mjs'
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
    let context,inputs={},range,active,live,prefix=[],stopped=false,suspended=false,pending,generation=0,viewportTimer
    const entries=new Set()
    const attempted=new Set()
    const fullRows=()=>{const rows=context?.bars()??[];return rows.length?[...prefix.filter(row=>row.time<rows[0].time),...rows]:prefix}
    const publish=entry=>{
      if(stopped||suspended||active!==entry)return
      // The renderer patches series objects in place. Keep cached windows owned
      // by this instance so visiting another window cannot replace their points.
      if(entry.output)context.emit(structuredClone(entry.output))
      if(entry.payload!==undefined)context.pushData(entry.payload)
    }
    const make=plan=>{
      const entry={rows:plan.rows,live:plan.live,instance:original.create(),output:null,payload:undefined,paused:false}
      entries.add(entry);active=entry
      if(entry.live){if(live){live.instance.stop();entries.delete(live)}live=entry}
      entry.instance.start({...context,live:context.live&&entry.live,bars:()=>entry.rows,
        emit:output=>{entry.output={...output,anchorTime:entry.rows[0]?.time};publish(entry)},pushData:payload=>{entry.payload=payload;publish(entry)},
        setStatus:status=>{if(active===entry&&!suspended)context.setStatus(status)},
      },inputs)
      for(const old of entries)if(entries.size>3&&old!==active&&old!==live){old.instance.stop();entries.delete(old)}
    }
    const sync=()=>{
      if(!context||stopped||suspended)return
      const canonical=context.bars()
      // Equal-time trade/brick sequences retain their existing logical runtime.
      if(isTickTimeframe(context.timeframe)||canonical.some(row=>row.key)){
        if(!active)make({rows:canonical,live:true})
        else{active.rows=canonical;active.instance.onBars()}
        return
      }
      const rows=fullRows(),warmup=nativeHistoryWarmup(original.type,inputs),plan=indicatorHistoryWindow(rows,range,warmup)
      if(!rows.length)return
      if(!range)range={left:plan.left,right:plan.right}
      const updateLive=entry=>{
        const next=rows.slice(historyIndex(rows,entry.rows[0].time))
        const changed=next.length!==entry.rows.length||next.some((row,index)=>!sameHistoryBar(row,entry.rows[index]))
        entry.rows=next;if(changed)entry.instance.onBars()
      }
      if(live)updateLive(live)
      const entry=[...entries].reverse().find(item=>item.live===plan.live&&item.rows[0].time<=(rows[Math.max(0,plan.first-warmup)]?.time??plan.left)&&(item.live||item.rows.at(-1).time>=(rows[plan.last]?.time??plan.right)))
      if(entry){const changed=active!==entry;active=entry;entries.delete(entry);entries.add(entry);if(changed){if(entry.paused){entry.paused=false;entry.instance.resume()}else publish(entry)}return}
      const fetchKey=`${generation}:${rows[0].time}:${plan.missing}`
      if(plan.missing&&!pending&&!attempted.has(fetchKey)&&String(context.symbol).startsWith('opentrading:')){
        const resolved=context.data?.resolve?.(context.symbol),provider=resolved&&context.data.providerInstance(resolved.provider)
        if(provider){
          attempted.add(fetchKey)
          const token=generation,first=rows[0].time,heikin=Number.isFinite(rows[0].rawOpen)
          pending=Promise.resolve(provider.getBars(context.symbol,context.timeframe,{to:first-1,limit:plan.missing})).then(earlier=>{
            if(stopped||token!==generation)return
            const values=heikin?chartSeriesBars(earlier,{type:'heikinashi'},null,context.timeframe):earlier
            prefix=[...new Map([...values,...prefix].map(row=>[row.time,row])).values()].sort((a,b)=>a.time-b.time)
            // Start from the additional context rather than retaining a shorter
            // provisional SMA/EMA state with an insufficient seed.
            if(active){active.instance.stop();entries.delete(active);if(live===active)live=undefined;active=undefined}
          }).catch(()=>{}).finally(()=>{if(token===generation){pending=undefined;sync()}})
        }
      }
      make(plan)
    }
    return {
      start(ctx,values){context=ctx;inputs={...values};sync()},
      onBars:sync,
      onViewport(next){range={left:next.from,right:next.to};clearTimeout(viewportTimer);viewportTimer=setTimeout(sync,120)},
      setInputs(values){inputs={...inputs,...values};generation++;pending=undefined;for(const entry of entries)entry.instance.stop();entries.clear();active=live=undefined;sync()},
      suspend(){suspended=true;for(const entry of entries){entry.paused=true;entry.instance.suspend()}},
      resume(){suspended=false;sync();if(active?.paused){active.paused=false;active.instance.resume()}},
      stop(){stopped=true;generation++;clearTimeout(viewportTimer);for(const entry of entries)entry.instance.stop();entries.clear();attempted.clear();prefix=[];active=live=undefined},
    }
  }}
}

export function registerNativeIndicatorHistory(){
  for(const type of nativeIndicatorTypes()){
    const original=getNativeIndicator(type),next=original&&withNativeIndicatorHistory(original)
    if(next&&next!==original)registerNativeIndicator(next)
  }
}
