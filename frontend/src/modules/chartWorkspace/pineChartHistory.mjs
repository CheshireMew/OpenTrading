import { name, args } from './pineAst.mjs'
import {__opentradingParsePine} from 'pinets'
import {PINE_TA_SIGNATURES} from './pineTaSignatures.mjs'
import {backendTimeframe,periodDuration} from './intervals.mjs'
import {codeOnly,linkPine} from './pineCompatibility.mjs'
import {lowerPineVaripFields} from './pineVaripCompat.mjs'
import {enableChartTail} from './pineChartTail.mjs'
import {timePlots,plotWindows,missingWindow,joinPlots} from './pineCalendarPlots.mjs'
import {isMomentumStudy,MOMENTUM_WARMUP,momentumWindow,momentumInputs,momentumView} from './momentumMinutes.mjs'
import {INDICATOR_CONTEXT_BARS,indicatorHistoryWindow,historyIndex as at,sameHistoryBar as same} from './indicatorHistory.mjs'

export const PINE_CHART_CONTEXT_BARS=INDICATOR_CONTEXT_BARS
const cacheSize=3,cacheBars=6000

// A literal lower-timeframe tuple assigned unconditionally (or on the
// last confirmed history bar) will be read during initialization. Start
// that one request while Pine prepares and evaluates its earlier candles.
function initialIntrabars(ast){
  const guaranteed=test=>name(test)==='barstate.islastconfirmedhistory'||
    (test?.operator==='||'&&(guaranteed(test.left)||guaranteed(test.right)))
  for(const statement of ast.body??[]){
    const body=statement.type==='IfStatement'&&guaranteed(statement.test)?statement.consequent.body:[statement]
    for(const item of body??[]){
      const call=item.declarations?.[0]?.init
      if(name(call?.callee)!=='request.security_lower_tf')continue
      const [symbol,tf,tuple,options]=args(call)
      const count=options?.properties?.find(field=>field.key?.name==='calc_bars_count')?.value?.value
      if(name(symbol)==='syminfo.tickerid'&&tf?.type==='Literal'&&/^[1-9]\d{0,3}$/.test(tf.value)&&
        tuple?.elements?.every(field=>['time','open','high','low','close','volume'].includes(name(field)))&&
        Number.isInteger(count)&&count>=1000)return {timeframe:String(tf.value),limit:count}
    }
  }
}

/** Estimate finite lookbacks before choosing a chart window; never use days as bars. */
export function pineChartWarmup(source,inputs={},props={},onParsed){
  let required=Math.max(0,Number(props.max_bars_back)||0)
  try{
    const parsed=__opentradingParsePine(lowerPineVaripFields(linkPine(source)?.source??source).source)
    if(!parsed.success)return Math.max(required,PINE_CHART_CONTEXT_BARS)
    onParsed?.(parsed.ast)
    const bindings=new Map()
    const visit=(node,callback)=>{
      if(!node||typeof node!=='object')return
      callback(node)
      for(const [key,value] of Object.entries(node))if(key!=='args'){
        if(Array.isArray(value))for(const child of value)visit(child,callback)
        else if(value&&typeof value==='object')visit(value,callback)
      }
    }
    const bind=(key,node)=>{const values=bindings.get(key)??[];values.push(node);bindings.set(key,values)}
    visit(parsed.ast,node=>{
      if(node.type==='VariableDeclarator'&&node.id?.type==='Identifier')bind(node.id.name,node.init)
      if(node.type==='ForStatement'){
        const variable=node.init?.declarations?.[0]?.id?.name
        const comparison=node.test?.type==='ConditionalExpression'?node.test.consequent:node.test
        if(variable&&comparison?.left?.name===variable)bind(variable,comparison.right)
      }
    })
    const value=(node,seen=new Set())=>{
      if(!node)return NaN
      if(node.type==='Literal')return typeof node.value==='number'?node.value:NaN
      if(node.type==='Identifier'){
        if(Number.isFinite(inputs[node.name]))return Number(inputs[node.name])
        if(seen.has(node.name))return NaN
        const values=(bindings.get(node.name)??[]).map(binding=>value(binding,new Set([...seen,node.name])))
        return values.length?Math.max(...values.map(number=>Number.isFinite(number)?number:PINE_CHART_CONTEXT_BARS)):NaN
      }
      if(node.type==='UnaryExpression'){const v=value(node.argument,seen);return node.operator==='-'?-v:node.operator==='+'?v:NaN}
      if(node.type==='BinaryExpression'){
        const left=value(node.left,seen),right=value(node.right,seen)
        return ({'+':()=>left+right,'-':()=>left-right,'*':()=>left*right,'/':()=>left/right,'%':()=>left%right})[node.operator]?.()??NaN
      }
      if(node.type==='ConditionalExpression')return Math.max(...[node.consequent,node.alternate].map(branch=>{const number=value(branch,seen);return Number.isFinite(number)?number:PINE_CHART_CONTEXT_BARS}))
      if(node.type==='CallExpression'){
        const callee=name(node.callee),values=args(node).map(arg=>value(arg.type==='AssignmentExpression'?arg.right:arg,seen))
        if(callee==='input'||callee.startsWith('input.'))return values[0]
        if(callee==='math.max')return Math.max(...values)
        if(callee==='math.min')return Math.min(...values)
        if(['int','float','math.ceil','math.floor','math.round','math.abs'].includes(callee))return ({int:Math.trunc,float:Number,'math.ceil':Math.ceil,'math.floor':Math.floor,'math.round':Math.round,'math.abs':Math.abs})[callee](values[0])
      }
      return NaN
    }
    const horizon=node=>{
      if(!node||typeof node!=='object')return 0
      let child=0
      for(const [key,item] of Object.entries(node))if(key!=='args'){
        if(Array.isArray(item))for(const nested of item)child=Math.max(child,horizon(nested))
        else if(item&&typeof item==='object')child=Math.max(child,horizon(item))
      }
      if(node.type==='MemberExpression'&&node.computed)return child+Math.max(0,Math.ceil(value(node.property))||0)
      if(node.type!=='CallExpression')return child
      const callee=name(node.callee),parameters=args(node),forms=PINE_TA_SIGNATURES[callee]
      if(!forms)return child
      const positional=parameters.filter(parameter=>parameter.type!=='AssignmentExpression')
      const form=forms.find(fields=>positional.length<=fields.length&&positional.length>=fields.filter(field=>!field.optional).length)??forms.at(-1)
      const named=new Map(parameters.filter(parameter=>parameter.type==='AssignmentExpression').map(parameter=>[parameter.left.name,parameter.right]))
      let length=0
      for(const [index,field] of form.entries())if(/length|len|period|leftbars|rightbars|smoothing|offset|occurrence/i.test(field.name)){
        const number=value(named.get(field.name)??positional[index])
        length+=Number.isFinite(number)?Math.max(0,number):PINE_CHART_CONTEXT_BARS
      }
      if(/^ta\.(ema|rma|atr|rsi|macd|dmi|supertrend|tsi)$/.test(callee))length*=10
      return child+Math.ceil(length)
    }
    required=Math.max(required,horizon(parsed.ast))
  }catch{required=Math.max(required,PINE_CHART_CONTEXT_BARS)}
  return required
}

export const pineChartWindow=indicatorHistoryWindow

// A rolling calendar lookback stored in Pine arrays isn't visible to the AST's
// bars-back analysis. Convert the requested days using the displayed resolution.
function calendarWarmup(source,timeframe){
  const days=source?.match(/^[ \t]*\/\/[ \t]*@opentrading-warmup-days[ \t]+(\d{1,3})\s*$/m)?.[1]
  if(!days)return 0
  const duration=periodDuration(timeframe)
  return duration>=60000 ? Math.ceil(Math.min(Number(days),366)*86400000/duration) : 0
}

// Keep the chart's native pagination for other feeds. Binance minute history
// has its own compact, closed-only endpoint. Give each page exact boundaries
// so that changing the viewport cannot shift minutes or bridge a trading gap.
const minute=60_000
async function readMinutes(fetchSeries,symbol,from,to){
  const end=Math.min(to,(Math.floor(Date.now()/minute)+1)*minute)
  if(from>=end)return []
  if(!/^BINANCE:[^;]+$/.test(symbol)){
    return fetchSeries(symbol,'1',{from,to:to-1,limit:Math.ceil((to-from)/minute)})
  }
  const closedEnd=Math.min(end,Math.floor(Date.now()/minute)*minute-2*minute)
  const pages=[]
  let cursor=from
  while(closedEnd-cursor>1000*minute){
    const stop=Math.min(closedEnd,cursor+20_000*minute)
    pages.push({from:cursor,to:stop-1,limit:(stop-cursor)/minute,minutePage:'closed'})
    cursor=stop
  }
  while(cursor<end){
    const stop=Math.min(end,cursor+1000*minute)
    pages.push({from:cursor,to:stop-1,limit:(stop-cursor)/minute,minutePage:'bars'})
    cursor=stop
  }
  const results=[]
  let index=0
  const read=async()=>{
    while(index<pages.length){
      const i=index++
      results[i]=await fetchSeries(symbol,'1',pages[i])
    }
  }
  try{await Promise.all([read(),read()])}finally{index=pages.length}
  return results.flat()
}

// Keep the overlapping history on BOTH sides of a pan. Only the last two
// minutes of the cached range may need to be refreshed on an ordinary tick.
function minuteHistory(fetchSeries){
  let cached=[],revision=0,pending=Promise.resolve()
  const invalidate=time=>{
    revision++
    cached.length=Number.isFinite(time)?at(cached,time):0
  }
  const load=async(symbol,tf,bounds)=>{
    const {from,to,limit}=bounds
    if(!Number.isFinite(from)||!Number.isFinite(to)||!Number.isFinite(limit))return fetchSeries(symbol,tf,bounds)
    const stamp=revision
    const start=Math.max(from,to-limit*minute)
    const head=cached[0]?.time,end=cached.at(-1)?.closeTime
    if(!cached.length||to<head||start>end||Math.max(to,end)-Math.min(start,head)>limit*minute){
      const rows=await readMinutes(fetchSeries,symbol,start,to)
      if(stamp===revision)cached=rows.slice()
      return rows
    }
    const refresh=cached[Math.max(0,cached.length-2)].time
    const next=Math.max(refresh,start)
    const first=at(cached,start),last=at(cached,Math.min(to,next))
    // A correction can trim the cache while either network read is pending.
    const existing=cached.slice(first,last)
    const before=start<head?await readMinutes(fetchSeries,symbol,start,head):[]
    const part=to>next?await readMinutes(fetchSeries,symbol,next,to):[]
    const rows=before.concat(existing,part)
    if(stamp===revision){
      if(to>=end){
        cached.length=last
        for(const row of part)cached.push(row)
      }
      if(before.length)cached=before.concat(cached)
    }
    return rows
  }
  // A wider viewport can supersede the first run before its data arrives.
  // Reuse the in-flight history, then request only the uncovered minutes.
  return {invalidate,load(...args){
    const result=pending.then(()=>load(...args))
    pending=result.then(()=>{},()=>{})
    return result
  }}
}

// When zooming out, keep the existing forming bar and its varip state.
// Only time-anchored plots and markers can be extended with older history.
// Index-based drawings and broker orders require their original single run.
function extendPlots(history,current,cut){
  const series=current.series.map((item,i)=>{
    const old=history.series[i]
    if(!item.points||!old?.points||item.id!==old.id)return item
    return {...item,points:old.points.slice(0,at(old.points,cut)).concat(item.points.slice(at(item.points,cut)))}
  })
  const older=(history.labels??[]).filter(label=>label.x<cut).map(label=>({...label,id:'history:'+label.id}))
  return {...current,anchorTime:history.anchorTime,series,labels:older.concat((current.labels??[]).filter(label=>label.x>=cut))}
}

/** One live context and a small cache of closed chart windows, shared by all Pine studies. */
export function createPineChartSession(engine,request,handlers,{source}={}){
  let stopped=false,active,live,range=request.visibleRange,inputs={...request.inputs},props={...request.props},prefix=[]
  const defaults=Object.fromEntries((request.prepared.props??[]).map(item=>[item.key,item.defval]))
  let intrabars
  const calendar=calendarWarmup(source,request.market.timeframe)
  const lookback=()=>Math.max(calendar,pineChartWarmup(source??'',inputs,{...defaults,...props},ast=>{intrabars=initialIntrabars(ast)}))
  let warmup=lookback()
  const entries=new Set(),fetchSeries=request.fetchSeries
  const minutes=calendar&&intrabars?.timeframe==='1'&&fetchSeries?minuteHistory(fetchSeries):undefined
  const sourceTicker=(minutes&&request.market.symbolInfo?.tickerid)||request.market.symbol
  const code=codeOnly(source??'')
  const usesViewport=body=>/\bchart\s*\.\s*(?:left|right)_visible_bar_time\b/.test(body)
  // PineTS scans the compiled function as text, including titles. Classify
  // the original code and its imported libraries before enabling tail mode.
  let dependent=usesViewport(code)
  if(!dependent&&/\bimport\s/.test(code)){
    try{dependent=Object.values(linkPine(source).snapshot).some(text=>usesViewport(codeOnly(text)))}
    catch{dependent=true}
  }
  const tickSensitive=/\b(?:varip|alert\s*\(|strategy\s*\(|import\s)/.test(code)
  const timeline=!!minutes&&!dependent&&!tickSensitive&&request.mode==='static'
  const momentum=timeline&&isMomentumStudy(source)&&request.market.chartStyle!=='heikinashi'
  const duration=momentum?periodDuration(request.market.timeframe):0
  const planFor=(rows,view)=>momentum?momentumWindow(rows,view,duration):pineChartWindow(rows,view,warmup)
  let pendingRange=false
  const indexedDrawings=/\b(?:line|label|box|polyline|linefill)\./.test(code)
  let lastSource
  const extendable=/\bvarip\b/.test(code)&&!/\b(?:import\s|(?:line|label|box|polyline|linefill)\.|(?:plotcandle|plotbar|barcolor|bgcolor|fill)\s*\()/.test(code)
  const canonical=()=>{
    const rows=request.getBars?.()??request.bars
    if(!prefix.length)return rows
    return rows.length?[...prefix.filter(row=>row.time<rows[0].time),...rows]:prefix
  }
  const emit=entry=>{
    if(!stopped&&entry.timeline&&entry.model&&entries.has(entry)){
      const rows=canonical(),windows=plotWindows(entries,rows)
      if(windows.length)handlers.onModel(joinPlots(windows,rows))
      return
    }
    if(stopped||!active?.model)return
    if(active.cut!=null&&live?.model){
      if(entry===active||entry===live)handlers.onModel(extendPlots(active.model,live.model,active.cut))
    }else if(active===entry){
      const {model,displayFrom}=entry
      if(!entry.tail&&entry.live&&!indexedDrawings&&displayFrom>entry.rows[0].time&&model.series){
        // Native live streams own their Pine state. Limit only the plot
        // payload leaving the worker, preserving drawing anchor indices.
        const series=model.series.map(item=>item.points?{...item,points:item.points.slice(at(item.points,displayFrom))}:item)
        handlers.onModel({...model,anchorTime:displayFrom,series})
      }else handlers.onModel(model)
    }
  }
  const discard=entry=>{
    entry.release?.();entry.session?.stop();entries.delete(entry)
    if(active===entry)active=undefined
  }
  // Compare the cached inputs, including the warm-up before the visible
  // range. A Worker delta cannot affect candles before its earliest patch.
  const invalidateHistory=(rows,changedFrom)=>{
    for(const entry of entries){
      if(entry.live||entry.rows.at(-1)?.time<changedFrom)continue
      const start=at(rows,entry.rows[0].time)
      if(entry.rows.some((bar,i)=>bar!==rows[start+i]&&!same(bar,rows[start+i])))discard(entry)
    }
  }
  const evict=()=>{
    const keepPlots=timeline&&live?.timeline
    const sizeOf=entry=>entry.live?0:entry.rows.length
    let size=[...entries].reduce((total,entry)=>total+sizeOf(entry),0)
    for(const entry of entries){
      if(keepPlots&&!entry.live&&entry.timeline&&!entry.pending){
        entry.session?.stop()
        entry.session=undefined
        entry.tail=undefined
      }
      if(entries.size<=(keepPlots?12:cacheSize)&&size<=(keepPlots?Math.max(100_000,warmup*2):cacheBars))continue
      if(entry===active||entry===live)continue
      discard(entry);size-=sizeOf(entry)
    }
  }
  const gateway=(entry,symbol,timeframe,bounds)=>{
    if(!fetchSeries)throw Error('No secondary market-data source')
    const first=entry.first
    if(first&&symbol===sourceTicker&&timeframe===intrabars.timeframe&&
      bounds.from===first.from&&bounds.to===first.to&&bounds.limit===intrabars.limit){
      entry.first=undefined
      return first.result
    }
    let duration
    try{duration=periodDuration(backendTimeframe(timeframe))}catch{return fetchSeries(symbol,timeframe,bounds)}
    if(minutes&&timeframe==='1'&&symbol===sourceTicker&&bounds.limit===intrabars.limit)
      return minutes.load(symbol,timeframe,{...bounds,from:Math.max(bounds.from??0,entry.tail?.refreshFrom??entry.rows[0].time)})
    // The upstream request adapter always added thirty days. Use enough source
    // candles to warm this script, while keeping an explicit shorter limit.
    const start=entry.rows[0].time-Math.max(0,warmup)*duration
    return fetchSeries(symbol,timeframe,{...bounds,from:bounds.from==null?bounds.from:Math.max(bounds.from,start)})
  }
  const prefetchIntrabars=(rows,from=rows[0]?.time)=>{
    const to=rows.at(-1)?.closeTime
    if(!fetchSeries||!intrabars||request.mode!=='static'||request.market.chartStyle==='heikinashi'||
      !/^\d+[smhdwM]$/.test(backendTimeframe(request.market.timeframe))||
      !Number.isFinite(to)||rows.length<2||periodDuration(intrabars.timeframe)>=periodDuration(request.market.timeframe))return
    const result=Promise.resolve().then(()=>(minutes?.load??fetchSeries)(sourceTicker,intrabars.timeframe,{from,to,limit:intrabars.limit}))
    result.catch(()=>{}) // The matching Pine call receives the original rejection.
    return {from,to,result}
  }
  const create=(plan,activate=true,early)=>{
    if(plan.more)pendingRange=true
    const entry={rows:plan.rows,live:plan.live,cut:plan.cut,model:null,session:null,viewport:plan.viewport??range,pending:true}
    entry.width=plan.rows.length
    if(timeline){
      const visible=at(entry.rows,plan.left??entry.viewport?.left??entry.rows[0].time)
      entry.readyFrom=entry.rows[momentum?0:Math.min(warmup,visible,entry.rows.length-1)].time
    }
    const prepared={...request.prepared}
    // Keep explicit live streams and viewport-dependent or broker scripts
    // on their native paths. Static history never shares a live snapshot.
    entry.incremental=entry.live&&request.mode==='static'&&!dependent&&/^\s*indicator\s*\(/m.test(code)
    if(entry.incremental||momentum){
      entry.tail=enableChartTail(prepared)
      entry.tail.from=entry.rows[0].time
    }
    if(momentum){
      entry.seedFrom=entry.rows[0].time-MOMENTUM_WARMUP
      entry.tail.minutes=momentumInputs(minutes.load,canonical,sourceTicker,intrabars.limit,duration===minute,request.replayClock)
      if(duration===minute){
        const all=canonical()
        entry.primarySeed=all.slice(at(all,entry.seedFrom),at(all,entry.rows[0].time))
      }
    }else entry.first=early&&early.from===entry.rows[0]?.time&&early.to===entry.rows.at(-1)?.closeTime
      ?early:prefetchIntrabars(entry.rows)
    entries.add(entry);if(activate)active=entry
    if(entry.live){live?.release?.();live?.session?.stop();if(live)entries.delete(live);live=entry}
    entry.session=engine.execute({...request,prepared,bars:entry.rows,getBars:()=>entry.tail?.input(entry.rows)??entry.rows,inputs,props,visibleRange:entry.viewport,
      mode:entry.live&&request.mode==='live'?'live':'static',historyState:'complete',fetchSeries:fetchSeries?(...args)=>gateway(entry,...args):undefined},{
      onModel:model=>{
        if(stopped||!entries.has(entry))return
        entry.pending=false
        entry.timeline=timeline&&timePlots(model)
        entry.model=entry.tail?{...model,anchorTime:Number.isFinite(entry.tail.renderedFrom)?entry.tail.renderedFrom:entry.rows[0].time}:model
        if(momentum)momentumView(entry.model,entry.tail.minutes.missing)
        emit(entry);evict()
        if(active!==entry&&active?.model&&!active.pending)handlers.onDone?.()
      },
      onError:error=>{
        entry.pending=false
        entry.release?.()
        if(stopped||!entries.has(entry))return
        if(active===entry)handlers.onError?.(error)
        else{entry.session?.stop();entries.delete(entry);if(live===entry)live=undefined}
      },
      onWarning:warning=>{if(!stopped&&active===entry)handlers.onWarning?.(warning)},
      onAlert:alert=>{if(!stopped&&entry===live)handlers.onAlert?.(alert)},
      onDone:()=>{
        entry.first=undefined;entry.pending=false;entry.release?.()
        if(stopped||!entries.has(entry))return
        if(pendingRange&&entry.timeline&&entries.has(entry)){
          pendingRange=false
          void refresh({viewport:true}).catch(error=>{if(!stopped)handlers.onError?.(error)})
        }else if(active===entry||active?.model&&!active.pending)handlers.onDone?.()
      },
    })
    evict();return entry
  }
  function advance(entry,rows,force,changedFrom){
    const previous=entry.rows,start=at(rows,previous[0].time),length=rows.length-start
    const differs=i=>rows[start+i]!==previous[i]&&!same(rows[start+i],previous[i])
    // Normal updates replace just the tail. A correction anywhere before
    // that invalidates all following Pine state and needs a fresh context.
    let revised=length<previous.length||rows[start]?.time!==previous[0].time
    for(let i=at(previous,changedFrom);!revised&&i<previous.length-1;i++){
      if(differs(i)){
        revised=true
        minutes?.invalidate(previous[i].time)
      }
    }
    if(revised){
      if(length)create({rows:rows.slice(start),live:true,viewport:entry.viewport},active===entry)
      return
    }
    if(force||length!==previous.length||differs(length-1)){
      for(let i=previous.length-1;i<length;i++)previous[i]=rows[start+i]
      entry.pending=true
      entry.session?.notifyBars()
    }
  }
  async function refresh({viewport=false,force=false,changedFrom=-Infinity}={}){
    if(stopped)return
    let rows=canonical(),plan=planFor(rows,range)
    if(!rows.length){handlers.onDone?.();return}
    if(!range)range={left:plan.left,right:plan.right}
    if(momentum&&!live&&!plan.live){
      // Applying the study (or changing its inputs) in the past must still
      // leave the panel and the live minute subscription at the latest bar.
      pendingRange=true
      create(planFor(rows,{left:rows[Math.max(0,rows.length-200)].time,right:rows.at(-1).time}))
      return
    }
    let historyEnd
    if(timeline&&live?.timeline){
      const windows=plotWindows(entries,rows)
      // The live context owns every new bar on the right, even if a zoom
      // previously extended the viewport beyond its left-hand lookback.
      const lastPast=Math.min(plan.last,at(rows,live.readyFrom)-1)
      const missing=lastPast>=plan.first&&missingWindow(windows,plan.first,lastPast)
      if(!missing){
        active=live
        if(viewport){pendingRange=false;emit(live);handlers.onDone?.()}
        else advance(live,rows,force,changedFrom)
        return
      }
      if(!viewport)advance(live,rows,force,changedFrom)
      if([...entries].some(e=>!e.live&&e.pending)){
        pendingRange=true
        return
      }
      // Retain the normal right padding for a short pan back, without
      // recalculating any fully covered interval or the forming candle.
      const next=windows.find(window=>window.start>missing.last)
      historyEnd=rows[Math.min(plan.to,next?.start??plan.to)-1].time
      pendingRange=missing.first>plan.first&&!!missingWindow(windows,plan.first,missing.first-1)
      const pad=plan.live?0:Math.min(momentum?2500:Infinity,Math.ceil(calendar/2),Math.max(plan.last-plan.first+1,Math.ceil(calendar/6)))
      const first=missing.first-Math.min(plan.from,pad)
      plan=planFor(rows,{left:rows[first].time,right:historyEnd})
      plan.live=false
    }else if(timeline&&live?.pending&&viewport){
      pendingRange=true
      return
    }
    const needed=rows[Math.max(0,plan.first-(momentum?0:warmup))]?.time??plan.left
    const keepLive=plan.live&&extendable&&live?.incremental&&live.rows[0].time>needed&&
      (live.rows.at(-1)?.closed===false||active?.cut!=null)&&live.model?.series?.every(item=>item.points)&&
      (live.model.labels??[]).every(label=>label.xloc==='bar_time')
    const cut=keepLive?live.rows[warmup]?.time:undefined
    if(!viewport&&historyEnd==null&&live&&(!plan.live||cut!=null)){
      // A burst may move the previously visible range into history before
      // the following viewport event. Keep its live counterpart caught up.
      if(live.tail&&!indexedDrawings&&!timeline)live.tail.from=cut??rows[Math.max(0,rows.length-live.width)].time
      advance(live,rows,force,changedFrom)
    }
    let found=[...entries].reverse().find(entry=>entry.cut===cut&&entry.rows[0].time<=needed&&
      (cut!=null||entry.live===plan.live&&(entry.live||entry.rows.at(-1).time>=(rows[plan.last]?.time??plan.right))))
    if(found&&viewport&&dependent&&(found.viewport?.left!==range?.left||found.viewport?.right!==range?.right))found=undefined
    let early
    if(!found&&plan.missing&&fetchSeries){
      const ticker=request.market.chartStyle==='heikinashi'&&!request.market.symbol.includes(';')?request.market.symbol+';heikinashi':request.market.symbol
      // Warm a full history page on continuous feeds. Adjacent pans then
      // reuse it, but the execution window still starts at the exact lookback.
      const block=/^BINANCE:[^;]+$/.test(ticker)&&
        /^(1m|5m|15m|30m|1h|4h)$/.test(backendTimeframe(request.market.timeframe))
      const limit=block?Math.ceil(plan.missing/1000)*1000:plan.missing
      if(block&&cut==null&&intrabars&&!minutes)early=prefetchIntrabars(plan.rows,rows[0].time-plan.missing*periodDuration(request.market.timeframe))
      const earlier=calendar&&block&&backendTimeframe(request.market.timeframe)==='1m'
        ?await readMinutes(fetchSeries,ticker,Math.max(0,rows[0].time-limit*minute),rows[0].time)
        :await fetchSeries(ticker,request.market.timeframe,{to:rows[0].time-1,limit})
      if(stopped)return
      prefix=[...new Map([...earlier,...prefix].map(row=>[row.time,row])).values()].sort((a,b)=>a.time-b.time)
      rows=canonical();plan=pineChartWindow(rows,{left:plan.left,right:plan.right},warmup)
    }
    if(!found){
      if(historyEnd!=null){
        plan.live=false
        plan.rows=plan.rows.slice(0,at(plan.rows,historyEnd)+1)
      }
      if(cut!=null)create({...plan,live:false,cut,rows:plan.rows.slice(0,at(plan.rows,cut))})
      else create(plan,true,early)
      return
    }
    const switched=active!==found;active=found;entries.delete(found);entries.add(found)
    if(found.live){
      found.displayFrom=Math.max(found.rows[0].time,plan.rows[0].time)
      found.width=plan.rows.length
    }
    if(found.tail){
      if(!indexedDrawings&&!timeline)found.tail.from=found.displayFrom
      if(viewport&&!found.pending&&found.tail.current&&found.tail.from<found.tail.renderedFrom){
        found.pending=true;found.tail.redraw=true;found.session.notifyBars();return
      }
    }
    if(!viewport&&found.live)advance(found,rows,force,changedFrom)
    // A native stream may stay quiet after markDirty. Restore its cached
    // frame immediately. A running incremental job will publish its own.
    if(switched&&(!found.tail||!found.pending))emit(found)
  }
  const initial=refresh().catch(error=>{if(!stopped)handlers.onError?.(error)})
  const restart=()=>{
    lastSource=undefined;pendingRange=false
    for(const entry of entries)discard(entry)
    live=undefined
    return refresh()
  }
  const control={
    async notifyBars(reason,changedFrom=-Infinity){
      await initial
      // A primary history backfill prepends hours. Its 'complete' message
      // replaces the primary array but does not revise all underlying minutes.
      if(changedFrom===-Infinity&&reason!=='complete'&&reason!=='replay')minutes?.invalidate()
      lastSource=undefined
      // Worker messages are serialized, but execute() starts asynchronously.
      // Never roll a live bar back while its previous tick is still running.
      if(live?.incremental&&live.pending)await new Promise(resolve=>{live.release=resolve})
      if(stopped)return
      const rows=canonical()
      if(momentum){
        for(const entry of entries){
          if(!entry.primarySeed||changedFrom>=entry.rows[0].time)continue
          const first=at(rows,entry.seedFrom)
          if(entry.primarySeed.length!==at(rows,entry.rows[0].time)-first||
            entry.primarySeed.some((bar,i)=>bar!==rows[first+i]&&!same(bar,rows[first+i])))return restart()
        }
        // A backwards replay seek or an extended, continuously running tab
        // must not retain data from the future or an ever-growing Pine state.
        if(live&&(!rows.length||rows.at(-1).time<live.rows.at(-1).time||rows[0].time>live.rows[0].time||
          rows.length-at(rows,live.rows[0].time)>8192||
          rows.at(-1).closeTime-live.seedFrom>intrabars.limit*minute))return restart()
      }
      invalidateHistory(rows,changedFrom)
      await refresh({force:reason===undefined||reason==='replay',changedFrom})
      if(active?.model&&!active.pending)handlers.onDone?.()
    },
    async setVisibleRange(next){await initial;range=next;await refresh({viewport:true})},
    async notifySource(change){
      await initial
      // A live minute can arrive while the first few hundred thousand rows
      // are still loading. Let that read populate the cache before trimming it.
      if(minutes&&live?.incremental&&live.pending)await new Promise(resolve=>{live.release=resolve})
      if(stopped)return
      if(change.reset){
        if(!momentum)return control.notifyBars()
        minutes.invalidate()
        return restart()
      }
      // Reuse only a consecutive, identical observation on the same feed.
      // Never extend freshness on a duplicate, or suppress a REST recheck
      // after a correction, reset, primary update or a different source.
      if(!tickSensitive&&change.changed===false&&live&&lastSource?.entry===live&&
        lastSource.key===change.key&&lastSource.time===change.time&&Date.now()<lastSource.until){
        if(active===live&&!live.pending)emit(live)
        if(!active?.pending)handlers.onDone?.()
        return
      }
      lastSource=undefined
      const rows=canonical(),last=rows.at(-1)
      if(change.changed)minutes?.invalidate(change.time)
      if(change.changed&&change.closed&&Number.isFinite(change.closeTime)){
        for(const entry of entries){
          if(!entry.live&&change.closeTime>(entry.seedFrom??entry.rows[0].time)&&change.time<(entry.rows.at(-1).closeTime??Infinity))discard(entry)
        }
      }
      // The final minute can arrive after the five-minute close. Rebuild that
      // bounded live window before committing an obsolete closed-bar state.
      if(live&&last&&change.changed&&change.closed&&Number.isFinite(change.closeTime)&&change.closeTime<=last.time&&change.closeTime>(live.seedFrom??live.rows[0].time)){
        const next=rows.slice(at(rows,live.rows[0].time))
        create({rows:next,live:true,viewport:live.viewport},active===live)
        if(!active)await refresh()
      }else await control.notifyBars(undefined,Infinity)
      if(live&&!tickSensitive)lastSource={entry:live,key:change.key,time:change.time,until:Date.now()+2000}
    },
    async update(next,nextProps){
      await initial;inputs={...inputs,...next};props={...props,...nextProps}
      warmup=lookback()
      await restart()
    },
    getContext:select=>(active?.cut!=null||active?.timeline&&live?.timeline?live:active)?.session?.getContext?.(select)??Promise.resolve(null),
    stop(){stopped=true;for(const entry of entries){entry.release?.();entry.session?.stop()}entries.clear();prefix=[];active=live=undefined},
  }
  return control
}
