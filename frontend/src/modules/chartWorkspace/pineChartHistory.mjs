import {__opentradingParsePine} from 'pinets'
import {PINE_TA_SIGNATURES} from './pineTaSignatures.mjs'
import {backendTimeframe,periodDuration} from './intervals.mjs'
import {linkPine} from './pineCompatibility.mjs'
import {lowerPineVaripFields} from './pineVaripCompat.mjs'
import {INDICATOR_CONTEXT_BARS,indicatorHistoryWindow,historyIndex as at,sameHistoryBar as same} from './indicatorHistory.mjs'

export const PINE_CHART_CONTEXT_BARS=INDICATOR_CONTEXT_BARS
const cacheSize=3,cacheBars=6000
const name=node=>node?.type==='Identifier'?node.name:node?.type==='MemberExpression'&&!node.computed?name(node.object)+'.'+node.property.name:''
const args=node=>node.arguments??node.args??[]

/** Estimate finite lookbacks before choosing a chart window; never use days as bars. */
export function pineChartWarmup(source,inputs={},props={}){
  let required=Math.max(0,Number(props.max_bars_back)||0)
  try{
    const parsed=__opentradingParsePine(lowerPineVaripFields(linkPine(source)?.source??source).source)
    if(!parsed.success)return Math.max(required,PINE_CHART_CONTEXT_BARS)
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

/** One live context and a small cache of closed chart windows, shared by all Pine studies. */
export function createPineChartSession(engine,request,handlers,{source}={}){
  let stopped=false,active,live,range=request.visibleRange,inputs={...request.inputs},props={...request.props},prefix=[]
  const defaults=Object.fromEntries((request.prepared.props??[]).map(item=>[item.key,item.defval]))
  let warmup=pineChartWarmup(source??'',inputs,{...defaults,...props})
  const entries=new Set(),fetchSeries=request.fetchSeries
  const canonical=()=>{
    const rows=request.getBars?.()??request.bars
    return rows.length?[...prefix.filter(row=>row.time<rows[0].time),...rows]:prefix
  }
  const emit=entry=>{if(!stopped&&active===entry&&entry.model)handlers.onModel(entry.model)}
  const evict=()=>{
    let size=[...entries].reduce((total,entry)=>total+entry.rows.length,0)
    for(const entry of entries){
      if(entries.size<=cacheSize&&size<=cacheBars)break
      if(entry===active||entry===live)continue
      entry.session?.stop();entries.delete(entry);size-=entry.rows.length
    }
  }
  const gateway=(entry,symbol,timeframe,bounds)=>{
    if(!fetchSeries)throw Error('No secondary market-data source')
    let duration
    try{duration=periodDuration(backendTimeframe(timeframe))}catch{return fetchSeries(symbol,timeframe,bounds)}
    // The upstream request adapter always added thirty days. Use enough source
    // candles to warm this script, while keeping an explicit shorter limit.
    const start=entry.rows[0].time-Math.max(0,warmup)*duration
    return fetchSeries(symbol,timeframe,{...bounds,from:bounds.from==null?bounds.from:Math.max(bounds.from,start)})
  }
  const create=(plan,activate=true)=>{
    const entry={rows:plan.rows,live:plan.live,model:null,session:null,viewport:plan.viewport??range,pending:true}
    entries.add(entry);if(activate)active=entry
    if(entry.live){live?.session?.stop();if(live)entries.delete(live);live=entry}
    entry.session=engine.execute({...request,bars:entry.rows,getBars:()=>entry.rows,inputs,props,visibleRange:entry.viewport,
      mode:entry.live&&request.mode==='live'?'live':'static',historyState:'complete',fetchSeries:fetchSeries?(...args)=>gateway(entry,...args):undefined},{
      onModel:model=>{entry.pending=false;entry.model=model;emit(entry);evict();if(active!==entry&&active?.model&&!active.pending)handlers.onDone?.()},
      onError:error=>{
        entry.pending=false
        if(stopped)return
        if(active===entry)handlers.onError?.(error)
        else{entry.session?.stop();entries.delete(entry);if(live===entry)live=undefined}
      },
      onWarning:warning=>{if(!stopped&&active===entry)handlers.onWarning?.(warning)},
      onAlert:alert=>{if(!stopped&&entry===live)handlers.onAlert?.(alert)},
      onDone:()=>{entry.pending=false;if(!stopped&&(active===entry||active?.model&&!active.pending))handlers.onDone?.()},
    })
    evict();return entry
  }
  async function refresh({viewport=false,force=false}={}){
    if(stopped)return
    let rows=canonical(),plan=pineChartWindow(rows,range,warmup)
    if(!rows.length)return
    if(!range)range={left:plan.left,right:plan.right}
    let found=[...entries].reverse().find(entry=>entry.live===plan.live&&entry.rows[0].time<=(rows[Math.max(0,plan.first-warmup)]?.time??plan.left)&&(entry.live||entry.rows.at(-1).time>=(rows[plan.last]?.time??plan.right)))
    const dependent=request.prepared.reactsToViewport&&/\bchart\.(?:left|right)_visible_bar/.test(source??'')
    if(found&&viewport&&dependent&&(found.viewport?.left!==range?.left||found.viewport?.right!==range?.right))found=undefined
    if(!found&&plan.missing&&fetchSeries){
      const ticker=request.market.chartStyle==='heikinashi'&&!request.market.symbol.includes(';')?request.market.symbol+';heikinashi':request.market.symbol
      const earlier=await fetchSeries(ticker,request.market.timeframe,{to:rows[0].time-1,limit:plan.missing})
      if(stopped)return
      prefix=[...new Map([...earlier,...prefix].map(row=>[row.time,row])).values()].sort((a,b)=>a.time-b.time)
      rows=canonical();plan=pineChartWindow(rows,range,warmup)
    }
    if(!found){create(plan);return}
    const switched=active!==found;active=found;entries.delete(found);entries.add(found)
    if(found.live){
      const from=at(rows,found.rows[0].time),next=rows.slice(from)
      const changed=next.length!==found.rows.length||next.some((row,index)=>!same(row,found.rows[index]))
      const revised=next.length<found.rows.length||next.slice(0,Math.max(0,found.rows.length-1)).some((row,index)=>!same(row,found.rows[index]))
      if(revised){create({...plan,rows:next,live:true});return}
      found.rows=next
      if(changed||force){found.pending=true;found.session?.notifyBars()}
    }
    if(switched)emit(found)
  }
  const initial=refresh().catch(error=>{if(!stopped)handlers.onError?.(error)})
  const control={
    async notifyBars(reason){
      await initial
      if(stopped)return
      // The live context keeps advancing while an older chart window is shown.
      if(live&&live!==active){
        const rows=canonical(),from=at(rows,live.rows[0].time),next=rows.slice(from)
        const changed=next.length!==live.rows.length||next.some((row,index)=>!same(row,live.rows[index]))
        const revised=next.length<live.rows.length||next.slice(0,Math.max(0,live.rows.length-1)).some((row,index)=>!same(row,live.rows[index]))
        if(revised)create({rows:next,live:true,viewport:live.viewport},false)
        else{live.rows=next;if(changed||reason===undefined){live.pending=true;live.session?.notifyBars()}}
      }
      await refresh({force:reason===undefined})
      if(active?.model&&!active.pending)handlers.onDone?.()
    },
    async setVisibleRange(next){await initial;range=next;await refresh({viewport:true})},
    async notifySource(change){
      await initial
      if(stopped)return
      const rows=canonical(),last=rows.at(-1)
      // The final minute can arrive after the five-minute close. Rebuild that
      // bounded live window before committing an obsolete closed-bar state.
      if(live&&last&&change.changed&&change.closed&&Number.isFinite(change.closeTime)&&change.closeTime<=last.time&&change.closeTime>live.rows[0].time){
        const next=rows.slice(at(rows,live.rows[0].time))
        create({rows:next,live:true,viewport:live.viewport},active===live)
      }else await control.notifyBars()
    },
    async update(next,nextProps){
      await initial;inputs={...inputs,...next};props={...props,...nextProps}
      warmup=pineChartWarmup(source??'',inputs,{...defaults,...props})
      for(const entry of entries)entry.session?.stop()
      entries.clear();active=live=undefined;await refresh()
    },
    getContext:select=>active?.session?.getContext?.(select)??Promise.resolve(null),
    stop(){stopped=true;for(const entry of entries)entry.session?.stop();entries.clear();prefix=[];active=live=undefined},
  }
  return control
}
