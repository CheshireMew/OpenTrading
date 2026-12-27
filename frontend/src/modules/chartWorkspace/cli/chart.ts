import { nextTick } from 'vue'
import type { ChartCell } from '@luxalgo/vela/workspace'
import type { InputValue } from '@luxalgo/vela'
import { chartApi } from '../api'
import { WorkspaceRenderer } from '../chartPresentation'
import { chartSeries } from '../chartExport'
import { fromVela, timeframes, velaTimeframe } from '../marketIdentity'
import { periodDuration, supportsTimeframe } from '../intervals.mjs'
import { capturePineLibraries, pineLibraryCatalog, rememberPineLibraries } from '../pineLibraryCatalog'
import { readiness } from '../indicatorTemplates'
import { rememberChartIndicatorPreferences } from '../indicatorPreferences'
import { copy, current, ensure, timestamp, type Controllers } from './types'

type Args = {id:string; cell?:string; revision?:string; dry_run?:boolean; limit:number; before?:string|number
  tf:string; kind:string; inputs:Record<string,InputValue>; at:number|string; to?:number|string
  tool:string; anchors:{time:number|string;price:number}[]; style:Record<string,unknown>; text?:string
  grid?:string; cells:{symbol:string;tf:string}[]; name?:string}
type Snapshot = {
  layout:string
  state:NonNullable<ReturnType<Controllers['chart']['snapshot']>>
  views:ReturnType<ChartCell['chart']['getVisibleRange']>[]
  inputs:Record<string, Record<string, InputValue>>[]
}
type Step = {before:Snapshot; after:Snapshot; expected:string}
const tail=<T>(array:readonly T[]|undefined)=>array?.[array.length-1]
const stamp=(ctx:Controllers)=>ctx.layouts.layouts.value.find(x=>x.id===ctx.layouts.layoutId.value)?.version??0
const drawTools = {hline:1,hray:1,vline:1,trendline:2,box:2,text:1,triangle:3,arrow:2,polyline:0,path:0}
const tools=Object.keys(drawTools)
const layouts:Record<string,number>={'1':1,'2h':2,'2v':2,'4':4,'8':8}
function summary(cell:ChartCell) {
  return {id:cell.id,symbol:fromVela(cell.symbol),tf:timeframes[cell.timeframe],style:cell.priceStyle,
    drawings:cell.chart.drawings.all(),indicators:cell.chart.indicators().map(h=>({id:h.id,title:h.title,
      kind:h.nativeType??'pine',visible:h.visible,inputs:h.inputValues(),props:h.propValues()}))}
}
function readData(ctx:Controllers,cell:ChartCell,a:Args) {
  const renderer=WorkspaceRenderer.forHost(cell.host)
  ensure(renderer,'Renderer not ready','unavailable')
  const before=a.before!=null?timestamp(a.before):Infinity
  const clock=ctx.chart.replay.active.value ? ctx.chart.replay.actualTime() : undefined
  const all=renderer.drawingBars.filter(bar=>bar.time<before && (clock==null || bar.time<=clock))
  const bars=all.slice(-a.limit).map(bar=>({...bar,closed:(bar as {closed?:boolean}).closed??null}))
  const first=bars[0]?.time,last=tail(bars)
  const indicators=chartSeries(cell).map(({id,title,points})=>({id,title,points:first==null?[]:
    points.filter(point=>point.time>=first && point.time<=last!.time)}))
  const symbol=fromVela(cell.symbol),tf=timeframes[cell.timeframe]
  return {cell:cell.id,symbol,tf,bars,indicators,forming:last?.closed===false?last:null,
    status:ctx.chart.seriesStatus(symbol,tf)??{status:ctx.chart.feedStatus.value},
    nextBefore:all.length>bars.length?first:null}
}
function snapshot(ctx:Controllers):Snapshot {
  const state=ctx.chart.snapshot()
  ensure(state,'Missing chart state','unavailable')
  const cells=current(ctx).cells()
  return copy({layout:ctx.layouts.layoutId.value,state,
    views:cells.map(cell=>cell.chart.getVisibleRange()),
    inputs:cells.map(cell=>Object.fromEntries(cell.chart.indicators().map(h=>[h.id,h.inputValues()])))})
}
const paint=async()=>{ await nextTick();await new Promise<void>(r=>setTimeout(r,40)) }
async function restore(ctx:Controllers,previous:Snapshot) {
  if(previous.layout!==ctx.layouts.layoutId.value) {
    // Another tab may have edited the destination since it was last open.
    await ctx.layouts.switchLayout(previous.layout)
    ensure(ctx.layouts.layoutId.value===previous.layout,'Layout unavailable','conflict')
    return
  }
  ctx.chart.restore({state:copy(previous.state)})
  const ws=current(ctx)
  await Promise.all(ws.cells().map(c=>c.chart.ready()))
  for(const [i,cell] of ws.cells().entries()) {
    // applyState refreshes shared indicator preferences. Undo an explicit input
    // edit through the same handles that originally changed those preferences.
    for(const handle of cell.chart.indicators()) {
      const inputs=previous.inputs[i]?.[handle.id]
      if(inputs && Object.entries(inputs).some(([k,v])=>handle.inputValues()[k]!==v))handle.setInputs(inputs)
    }
    const range=previous.views[i]
    if(range)cell.chart.setVisibleRange(range)
  }
}
async function chartLayout(ctx:Controllers,a:Args) {
  const cells=a.cells??[]
  const count=cells.length, grid=a.grid??({1:'1',2:'2h',3:'g1x3',4:'4',6:'g2x3',8:'8',9:'g3x3',12:'g3x4',16:'g4x4'} as Record<number,string>)[count]
  ensure(grid || a.name && !count,'Specify layout name or grid')
  if(grid){
    const dimensions=/^g([1-4])x([1-4])$/.exec(grid)
    const size=dimensions?Number(dimensions[1])*Number(dimensions[2]):layouts[grid]
    ensure(Number.isInteger(size) && (!count||size===count),'Invalid grid or cell count')
  }
  for(const cell of cells) {
    const info=ctx.chart.symbols.value.find(s=>s.id===cell.symbol)
    ensure(info && supportsTimeframe(info,cell.tf),'Unsupported symbol or timeframe: '+cell.symbol+' '+cell.tf)
  }
  if(a.name)ensure(a.name.length<=160 && a.name.trim(),'Invalid layout name')
  if(a.dry_run)return {grid,cells,name:a.name}
  if(a.name) {
    await ctx.layouts.saveNow(true)
    ensure(ctx.layouts.saveStatus.value==='saved','Original layout not committed','conflict')
    current(ctx)
    const prior=ctx.layouts.layoutId.value
    await ctx.layouts.saveAsLayout(a.name)
    ensure(ctx.layouts.layoutId.value!==prior,'Could not create layout','conflict')
  }
  if(count)for(const option of ['symbol','timeframe'])ctx.chart.setSync(option,false)
  if(grid)await ctx.chart.setLayout(grid)
  const targets=current(ctx).cells()
  ensure(!count||targets.length===count,'Unexpected cell count','unavailable')
  for(const [index,spec] of cells.entries()) {
    const target=targets[index]
    current(ctx)
    await ctx.chart.selectSymbol(spec.symbol,target.id)
    await ctx.chart.setPeriod(velaTimeframe(spec.tf),target.id)
    await target.chart.ready()
    ensure(fromVela(target.symbol)===spec.symbol && timeframes[target.timeframe]===spec.tf,'Unable to apply cell '+target.id)
  }
  return {grid:ctx.chart.layout.value,layoutId:ctx.layouts.layoutId.value,cells:targets.map(summary)}
}

function drawing(cell:ChartCell,op:string,a:Args) {
  const store=cell.chart.drawings, prior=store.all().find(d=>d.id===a.id)
  if(op!=='chart.draw')ensure(prior && !prior.locked,'Drawing not found or locked','conflict')
  if(op==='chart.remove') {
    if(!a.dry_run) {
      store.remove(a.id)
      ensure(!store.all().some(d=>d.id===a.id),'Drawing still exists')
    }
    return {removed:a.id}
  }
  const type=(a.tool==='rectangle'?'box':a.tool) as keyof typeof drawTools
  ensure(tools.includes(type) && (!prior||prior.type===type),'Invalid drawing tool')
  ensure(drawTools[type]?a.anchors.length===drawTools[type]:a.anchors.length>=2,'Invalid number of anchors')
  const anchors=a.anchors.map(p=>({time:timestamp(p.time),price:p.price}))
  ensure(anchors.every(p=>Number.isFinite(p.price)),'Non-numeric price')
  ensure(type!=='text'||a.text||prior?.text,'Text required')
  const style={...prior?.style,...a.style}
  const text=a.text!==undefined?{size:'normal' as const,hAlign:'center' as const,vAlign:'top' as const,...prior?.text,value:a.text}:prior?.text
  const init={anchors,style,text}
  if(a.dry_run)return {type,...init}
  let id=prior?.id
  if(prior)store.update(prior.id,{...init,style:{...prior.style,...a.style}})
  else id=store.add(type,init)?.id
  const actual=store.all().find(d=>d.id===id)
  ensure(actual && actual.type===type && anchors.every((p,i)=>p.price===actual.anchors[i]?.price && p.time===actual.anchors[i]?.time),
    'The chart did not apply the requested anchors')
  return actual
}

async function indicator(ctx:Controllers,cell:ChartCell,op:string,a:Args) {
  const chart=cell.chart
  let handle=chart.indicators().find(h=>h.id===a.id)
  let before:Record<string,InputValue>|undefined
  const original=new Set(chart.indicators())
  if(op==='indicator.add') {
    if(a.kind.startsWith('pine:')) {
      const docs=await chartApi.documents('scripts'),script=docs.find(doc=>doc.id===a.kind.slice(5))
      ensure(script,'Unknown Pine script','not_found')
      const source=String(script.data.source), libraries=capturePineLibraries(source,pineLibraryCatalog(docs))
      if(a.dry_run)return {kind:a.kind,inputs:a.inputs,version:script.version}
      current(ctx)
      const id=crypto.randomUUID()
      rememberPineLibraries(id,source,libraries)
      handle=chart.addIndicator(source,{id,language:'pine',inputs:a.inputs})
    } else {
      ensure((await chart.availableNativeIndicators()).some(d=>d.type===a.kind && d.supported),'Unsupported native indicator')
      if(a.dry_run)return {kind:a.kind,inputs:a.inputs}
      current(ctx)
      handle=chart.addNativeIndicator(a.kind,{inputs:a.inputs})
    }
  } else {
    ensure(handle,'Indicator not found','not_found')
    if(op==='indicator.remove') {
      if(!a.dry_run) {
        handle.remove()
        ensure(!chart.indicators().some(h=>h.id===a.id),'Removal failed')
      }
      return {removed:a.id}
    }
    ensure(op==='indicator.update','Unknown indicator operation')
    before=copy(handle.inputValues())
    ensure(Object.keys(a.inputs).every(key=>Object.prototype.hasOwnProperty.call(before,key)),'Unknown indicator input')
    if(a.dry_run)return {before,inputs:a.inputs}
  }
  try {
    if(before)handle.setInputs(a.inputs)
    else await readiness(handle,chart,new AbortController().signal)
    await paint()
    ensure(chart.indicators().includes(handle) && Object.entries(a.inputs).every(([k,v])=>handle!.inputValues()[k]===v),'Indicator inputs not applied')
  } catch(error) {
    if(before)handle.setInputs(before)
    else if(!original.has(handle))handle.remove()
    throw error
  }
  rememberChartIndicatorPreferences(chart)
  return {id:handle.id,inputs:handle.inputValues()}
}

async function locate(ctx:Controllers,cell:ChartCell,a:Args) {
  const at=timestamp(a.at), step=periodDuration(timeframes[cell.timeframe])
  const from=a.to==null?at-step*25:at,to=a.to==null?at+step*25:timestamp(a.to)
  ensure(step>0 && to>from,'A valid time range is required')
  const loaded=()=>WorkspaceRenderer.forHost(cell.host)?.drawingBars??[]
  const latest=tail(loaded())?.time
  ensure(latest!=null && latest+step>=at,'Time outside loaded market','unavailable')
  const depth=Math.ceil((latest-from)/step)+60
  if(a.dry_run)return {from,to,depth}
  if(loaded()[0]?.time>at) {
    await cell.chart.setMarket({bars:Math.max(depth,cell.chart.market.bars??0)})
    await cell.chart.historyComplete()
    current(ctx)
    ensure(loaded()[0]?.time<=at,'History unavailable for the requested time','unavailable')
  }
  cell.chart.setVisibleRange({from,to})
  await paint()
  const range=cell.chart.getVisibleRange()
  ensure(range && range.from<=at+step && range.to>=at-step,'Requested time is not visible','unavailable')
  return {range}
}

export function createChartCommands(ctx:Controllers) {
  const undo:Step[]=[],redo:Step[]=[]
  let identity='',revision=''
  function status() {
    const ws=current(ctx),cells=ws.cells().map(summary)
    const layout={id:ctx.layouts.layoutId.value,version:stamp(ctx),grid:ctx.chart.layout.value}
    const value=JSON.stringify([layout,cells,ws.active.id,ctx.chart.sync.value])
    if(identity!==value){identity=value;revision=crypto.randomUUID()}
    return {revision,layout,active:ws.active.id,cells,canUndo:tail(undo)?.expected===revision,canRedo:tail(redo)?.expected===revision}
  }
  async function persist() {
    await paint()
    current(ctx)
    await ctx.layouts.saveNow(true)
    const doc=await chartApi.document('layouts',ctx.layouts.layoutId.value)
    ensure(ctx.layouts.saveStatus.value==='saved' && doc.version===stamp(ctx),'Layout not committed','conflict')
  }
  return async (_ctx:Controllers,op:string,a:Args)=>{
    const ws=current(ctx),cell=a.cell?ws.cells().find(c=>c.id===a.cell):ws.active
    ensure(cell,'Unknown cell','not_found')
    if(op==='chart.read') {
      const indicators=await cell.chart.availableNativeIndicators()
      return {...status(),ready:{...ctx.ready},status:ctx.chart.feedStatus.value,error:ctx.chart.feedError.value,
        replay:ctx.chart.replay.active.value,snapshot:ctx.chart.snapshotRun.value,tools:drawTools,
        layouts:ctx.layouts.layouts.value.map(({id,version,name})=>({id,version,name})),
        availableIndicators:indicators.filter(i=>i.supported).map(i=>i.type),
        views:ws.cells().map(c=>({id:c.id,range:c.chart.getVisibleRange(),latest:tail(WorkspaceRenderer.forHost(c.host)?.drawingBars)??null}))}
    }
    if(op==='chart.data')return readData(ctx,cell,a)
    ensure(ctx.ready.layouts, 'Load saved layouts before editing the chart', 'not_ready')
    ensure(!ctx.chart.replay.active.value && !ctx.chart.snapshotRun.value,'Exit replay or frozen view before editing','conflict')
    const layouts=await chartApi.documents('layouts')
    ensure((layouts.find(l=>l.id===ctx.layouts.layoutId.value)?.version??0)===stamp(ctx),'Layout has changed in another tab','conflict')
    const live=status()
    ensure((a.dry_run && !a.revision)||live.revision===a.revision,'Re-read chart.read before editing','conflict')
    const backwards=op==='chart.undo',history=backwards||op==='chart.redo',stack=backwards?undo:redo
    const entry=tail(stack)
    const before=snapshot(ctx)
    let changes:unknown
    if(history){
      ensure(entry && entry.expected===live.revision,'No matching history entry','conflict')
      if(!a.dry_run)await restore(ctx,backwards?entry.before:entry.after)
      changes={operation:op}
    } else if(op==='chart.switch'){
      ensure(layouts.some(l=>l.id===a.id && !(l.data.state as {replay?:{active?:boolean}})?.replay?.active),'Unknown or replay layout')
      if(!a.dry_run) {
        await ctx.layouts.switchLayout(a.id)
        ensure(ctx.layouts.layoutId.value===a.id,'Layout switch failed')
      }
      changes={layoutId:a.id}
    } else if(op==='chart.layout') {
      changes=await chartLayout(ctx,a)
    } else if(op==='chart.goto')changes=await locate(ctx,cell,a)
    else if(['chart.draw','chart.update','chart.remove'].includes(op))changes=drawing(cell,op,a)
    else if(op.startsWith('indicator.'))changes=await indicator(ctx,cell,op,a)
    else throw new Error('Unknown chart action')
    if(a.dry_run)return {dryRun:true,revision:live.revision,changes}
    await persist()
    identity=''
    const expected=status().revision
    if(history && entry) {
      stack.pop()
      const previous=tail(stack)
      if(previous)previous.expected=expected
      ;(backwards?redo:undo).push({...entry,expected})
    } else {
      if(tail(undo)?.expected!==live.revision)undo.length=0
      undo.push({before,after:snapshot(ctx),expected})
      if(undo.length>12)undo.shift()
      redo.length=0
    }
    return {...status(),changes,verified:true}
  }
}
