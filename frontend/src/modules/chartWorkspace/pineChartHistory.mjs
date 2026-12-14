import {__opentradingParsePine} from 'pinets'
import {PINE_TA_SIGNATURES} from './pineTaSignatures.mjs'
import {backendTimeframe,periodDuration} from './intervals.mjs'
import {codeOnly,linkPine} from './pineCompatibility.mjs'
import {lowerPineVaripFields} from './pineVaripCompat.mjs'
import {enableChartTail} from './pineChartTail.mjs'
import {INDICATOR_CONTEXT_BARS,indicatorHistoryWindow,historyIndex as at,sameHistoryBar as same} from './indicatorHistory.mjs'

export const PINE_CHART_CONTEXT_BARS=INDICATOR_CONTEXT_BARS
const cacheSize=3,cacheBars=6000
const name=node=>node?.type==='Identifier'?node.name:node?.type==='MemberExpression'&&!node.computed?name(node.object)+'.'+node.property.name:''
const args=node=>node.arguments??node.args??[]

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
  let warmup=pineChartWarmup(source??'',inputs,{...defaults,...props},ast=>{intrabars=initialIntrabars(ast)})
  const entries=new Set(),fetchSeries=request.fetchSeries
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
  let lastSource
  const extendable=/\bvarip\b/.test(code)&&!/\b(?:import\s|(?:line|label|box|polyline|linefill)\.|(?:plotcandle|plotbar|barcolor|bgcolor|fill)\s*\()/.test(code)
  const canonical=()=>{
    const rows=request.getBars?.()??request.bars
    if(!prefix.length)return rows
    return rows.length?[...prefix.filter(row=>row.time<rows[0].time),...rows]:prefix
  }
  const emit=entry=>{
    if(stopped||!active?.model)return
    if(active.cut!=null&&live?.model){
      if(entry===active||entry===live)handlers.onModel(extendPlots(active.model,live.model,active.cut))
    }else if(active===entry){
      const {model,displayFrom}=entry
      if(!entry.tail&&entry.live&&displayFrom>entry.rows[0].time&&model.series){
        // Native live streams own their Pine state. Limit only the plot
        // payload leaving the worker, preserving drawing anchor indices.
        const series=model.series.map(item=>item.points?{...item,points:item.points.slice(at(item.points,displayFrom))}:item)
        handlers.onModel({...model,series})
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
    let size=[...entries].reduce((total,entry)=>total+(entry.live?0:entry.rows.length),0)
    for(const entry of entries){
      if(entries.size<=cacheSize&&size<=cacheBars)break
      if(entry===active||entry===live)continue
      discard(entry);size-=entry.rows.length
    }
  }
  const gateway=(entry,symbol,timeframe,bounds)=>{
    if(!fetchSeries)throw Error('No secondary market-data source')
    const first=entry.first
    if(first&&symbol===request.market.symbol&&timeframe===intrabars.timeframe&&
      bounds.from===first.from&&bounds.to===first.to&&bounds.limit===intrabars.limit){
      entry.first=undefined
      return first.result
    }
    let duration
    try{duration=periodDuration(backendTimeframe(timeframe))}catch{return fetchSeries(symbol,timeframe,bounds)}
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
    const result=Promise.resolve().then(()=>fetchSeries(request.market.symbol,intrabars.timeframe,{from,to,limit:intrabars.limit}))
    result.catch(()=>{}) // The matching Pine call receives the original rejection.
    return {from,to,result}
  }
  const create=(plan,activate=true,early)=>{
    const entry={rows:plan.rows,live:plan.live,cut:plan.cut,model:null,session:null,viewport:plan.viewport??range,pending:true}
    entry.width=plan.rows.length
    const prepared={...request.prepared}
    // Keep explicit live streams and viewport-dependent or broker scripts
    // on their native paths. Static history never shares a live snapshot.
    entry.incremental=entry.live&&request.mode==='static'&&!dependent&&/^\s*indicator\s*\(/m.test(code)
    if(entry.incremental){
      entry.tail=enableChartTail(prepared)
      entry.tail.from=entry.rows[0].time
    }
    entry.first=early&&early.from===entry.rows[0]?.time&&early.to===entry.rows.at(-1)?.closeTime
      ?early:prefetchIntrabars(entry.rows)
    entries.add(entry);if(activate)active=entry
    if(entry.live){live?.release?.();live?.session?.stop();if(live)entries.delete(live);live=entry}
    entry.session=engine.execute({...request,prepared,bars:entry.rows,getBars:()=>entry.tail?.input(entry.rows)??entry.rows,inputs,props,visibleRange:entry.viewport,
      mode:entry.live&&request.mode==='live'?'live':'static',historyState:'complete',fetchSeries:fetchSeries?(...args)=>gateway(entry,...args):undefined},{
      onModel:model=>{
        entry.pending=false
        entry.model=entry.tail?{...model,anchorTime:entry.rows[0].time}:model
        emit(entry);evict()
        if(active!==entry&&active?.model&&!active.pending)handlers.onDone?.()
      },
      onError:error=>{
        entry.pending=false
        entry.release?.()
        if(stopped)return
        if(active===entry)handlers.onError?.(error)
        else{entry.session?.stop();entries.delete(entry);if(live===entry)live=undefined}
      },
      onWarning:warning=>{if(!stopped&&active===entry)handlers.onWarning?.(warning)},
      onAlert:alert=>{if(!stopped&&entry===live)handlers.onAlert?.(alert)},
      onDone:()=>{entry.first=undefined;entry.pending=false;entry.release?.();if(!stopped&&(active===entry||active?.model&&!active.pending))handlers.onDone?.()},
    })
    evict();return entry
  }
  function advance(entry,rows,force,changedFrom){
    const previous=entry.rows,start=at(rows,previous[0].time),length=rows.length-start
    const differs=i=>rows[start+i]!==previous[i]&&!same(rows[start+i],previous[i])
    // Normal updates replace just the tail. A correction anywhere before
    // that invalidates all following Pine state and needs a fresh context.
    let revised=length<previous.length||rows[start]?.time!==previous[0].time
    for(let i=at(previous,changedFrom);!revised&&i<previous.length-1;i++)revised=differs(i)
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
    let rows=canonical(),plan=pineChartWindow(rows,range,warmup)
    if(!rows.length)return
    if(!range)range={left:plan.left,right:plan.right}
    const needed=rows[Math.max(0,plan.first-warmup)]?.time??plan.left
    const keepLive=plan.live&&extendable&&live?.incremental&&live.rows[0].time>needed&&
      (live.rows.at(-1)?.closed===false||active?.cut!=null)&&live.model?.series?.every(item=>item.points)&&
      (live.model.labels??[]).every(label=>label.xloc==='bar_time')
    const cut=keepLive?live.rows[warmup]?.time:undefined
    if(!viewport&&live&&(!plan.live||cut!=null)){
      // A burst may move the previously visible range into history before
      // the following viewport event. Keep its live counterpart caught up.
      if(live.tail)live.tail.from=cut??rows[Math.max(0,rows.length-live.width)].time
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
      if(block&&cut==null&&intrabars)early=prefetchIntrabars(plan.rows,rows[0].time-plan.missing*periodDuration(request.market.timeframe))
      const earlier=await fetchSeries(ticker,request.market.timeframe,{to:rows[0].time-1,limit})
      if(stopped)return
      prefix=[...new Map([...earlier,...prefix].map(row=>[row.time,row])).values()].sort((a,b)=>a.time-b.time)
      rows=canonical();plan=pineChartWindow(rows,range,warmup)
    }
    if(!found){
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
      found.tail.from=found.displayFrom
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
  const control={
    async notifyBars(reason,changedFrom=-Infinity){
      await initial
      lastSource=undefined
      // Worker messages are serialized, but execute() starts asynchronously.
      // Never roll a live bar back while its previous tick is still running.
      if(live?.incremental&&live.pending)await new Promise(resolve=>{live.release=resolve})
      if(stopped)return
      const rows=canonical()
      invalidateHistory(rows,changedFrom)
      await refresh({force:reason===undefined,changedFrom})
      if(active?.model&&!active.pending)handlers.onDone?.()
    },
    async setVisibleRange(next){await initial;range=next;await refresh({viewport:true})},
    async notifySource(change){
      await initial
      if(stopped)return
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
      if(change.changed&&change.closed&&Number.isFinite(change.closeTime)){
        for(const entry of entries){
          if(!entry.live&&change.closeTime>entry.rows[0].time&&change.time<(entry.rows.at(-1).closeTime??Infinity))discard(entry)
        }
      }
      // The final minute can arrive after the five-minute close. Rebuild that
      // bounded live window before committing an obsolete closed-bar state.
      if(live&&last&&change.changed&&change.closed&&Number.isFinite(change.closeTime)&&change.closeTime<=last.time&&change.closeTime>live.rows[0].time){
        const next=rows.slice(at(rows,live.rows[0].time))
        create({rows:next,live:true,viewport:live.viewport},active===live)
        if(!active)await refresh()
      }else await control.notifyBars(undefined,Infinity)
      if(live&&!tickSensitive)lastSource={entry:live,key:change.key,time:change.time,until:Date.now()+2000}
    },
    async update(next,nextProps){
      await initial;lastSource=undefined;inputs={...inputs,...next};props={...props,...nextProps}
      warmup=pineChartWarmup(source??'',inputs,{...defaults,...props})
      for(const entry of entries){entry.release?.();entry.session?.stop()}
      entries.clear();active=live=undefined;await refresh()
    },
    getContext:select=>(active?.cut!=null?live:active)?.session?.getContext?.(select)??Promise.resolve(null),
    stop(){stopped=true;for(const entry of entries){entry.release?.();entry.session?.stop()}entries.clear();prefix=[];active=live=undefined},
  }
  return control
}
