import type { Vela,VisibleRange,DrawingsDocument } from '@luxalgo/vela'
import { registerStatePersistence, type ExternalIndicatorEntry } from '@luxalgo/vela/plugin'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { checkPine } from './pineCompatibility.mjs'
import {rememberPineLibraries,rememberedPineLibraries,type PineLibrarySources} from './pineLibraryCatalog'
import { DEFAULT_CANDLE_SPACING, WorkspaceRenderer, type WorkspacePriceScale } from './chartPresentation'
import { fromVela, velaSymbol } from './marketIdentity'
import { createDrawingSync } from './drawingSync'
import {isPriceChart,type PriceTimeline} from './priceChartTypes'
import {isTickTimeframe} from './intervals.mjs'
import { bindIndicatorPreferences, preferredPineSettings } from './indicatorPreferences'

const sources = new WeakMap<Vela,Map<string,{scriptId?:string;version?:number;libraries?:PineLibrarySources}>>()
const VIEWPORT_VERSION = 5
const renderers = new WeakMap<Vela, WorkspaceRenderer>()
const pendingCandleSpacings = new WeakMap<Vela, unknown>()
const priceScaleOwners = new WeakMap<Vela, string>()
export function bindWorkspaceRenderer(chart: Vela, host: HTMLElement) {
  const renderer = WorkspaceRenderer.forHost(host)
  if (!renderer || renderers.has(chart)) return
  renderers.set(chart, renderer)
  if (pendingCandleSpacings.has(chart)) {
    renderer.setDefaultCandleSpacing(pendingCandleSpacings.get(chart), false)
    pendingCandleSpacings.delete(chart)
  }
  renderer.bindChartFeatures?.(chart)
  if (!priceScaleOwners.has(chart)) priceScaleOwners.set(chart, fromVela(chart.market.symbol ?? ''))
  renderer.onBeforeSetBars(() => {
    const symbol = fromVela(chart.market.symbol ?? '')
    // Timeframe/replay-provider changes keep the same instrument's window.
    // Reconcile at the data boundary: overlapping loads may share load:start.
    if (priceScaleOwners.get(chart) !== symbol) renderer.restorePriceScale(null)
    priceScaleOwners.set(chart, symbol)
  })
}
registerStatePersistence({key:'opentrading.priceScale',scope:'cell',serialize:ctx=>{
  const scale=ctx.chart.renderer.get('opentrading.priceScale') as WorkspacePriceScale|undefined
  return scale?{version:2,symbol:fromVela(ctx.chart.market.symbol??''),range:scale.range,onlyPrice:scale.onlyPrice}:undefined
},restore:(payload,ctx)=>{
  if(!payload||typeof payload!=='object')return
  const saved=payload as {version?:number;symbol?:string;range?:{min:number;max:number}|null;onlyPrice?:boolean}
  if(![1,2].includes(saved.version??0)||typeof saved.symbol!=='string')return
  if(saved.onlyPrice!==undefined&&typeof saved.onlyPrice!=='boolean')return
  const range=saved.range
  if(range!==null&&(!range||!Number.isFinite(range.min)||!Number.isFinite(range.max)||range.max<=range.min))return
  // Cell extensions restore before setMarket and before newly created cells
  // are bound. The public feature bridge is already available at that point.
  const scale=ctx.chart.renderer.get('opentrading.priceScale') as WorkspacePriceScale|undefined
  if(!scale)return
  priceScaleOwners.set(ctx.chart,fromVela(saved.symbol))
  ctx.chart.renderer.set('scalePriceOnly',saved.onlyPrice??true)
  scale.restore(range)
}})
// Vela's cell snapshot reads its initial bars budget, while setMarket changes the
// live budget. Preserve the requested depth when a cell is pooled by a layout.
registerStatePersistence({key:'opentrading.historyDepth',scope:'cell',serialize:ctx=>ctx.chart.market.bars,restore:(payload,ctx)=>{
  if(typeof payload==='number'&&Number.isFinite(payload)&&payload>0&&payload!==ctx.chart.market.bars)
    queueMicrotask(()=>{void ctx.chart.setMarket({bars:payload})})
}})
registerStatePersistence({key:'opentrading.viewport',scope:'cell',serialize:ctx=>{
  const renderer=renderers.get(ctx.chart),range=renderer?.viewportRange()??ctx.chart.getVisibleRange()
  const defaultSpacing=renderer?.defaultCandleSpacing??DEFAULT_CANDLE_SPACING
  const style=ctx.chart.renderer.get('priceStyle'),timeline=ctx.chart.renderer.get('opentrading.priceTimeline') as PriceTimeline|undefined
  if(timeline&&(isPriceChart(style)||isTickTimeframe(ctx.chart.market.timeframe)||renderer?.hasReadableViewport&&timeline.viewport.rightOffset>=0))
    return {version:VIEWPORT_VERSION,range,defaultSpacing,style,timeframe:ctx.chart.market.timeframe,viewport:timeline.viewport}
  // A renderer still alive during hot reload has not received the new default.
  // Do not mark its old wide viewport as migrated when that instance saves.
  return renderer?.hasReadableViewport?{version:VIEWPORT_VERSION,range,defaultSpacing,...(timeline?{followLatest:false}:{})}:range
},restore:(payload,ctx)=>{
  // Replace old, overly wide startup views once. Subsequent user zoom/pan
  // choices use the versioned payload and restore exactly as saved.
  const saved=payload as {version?:number;range?:VisibleRange;defaultSpacing?:number;style?:string;timeframe?:string;viewport?:PriceTimeline['viewport'];followLatest?:boolean}|null
  const defaultSpacing=saved?.defaultSpacing??DEFAULT_CANDLE_SPACING,renderer=renderers.get(ctx.chart)
  // Fresh cells restore extension state before their renderer is bound.
  if(renderer)renderer.setDefaultCandleSpacing(defaultSpacing,false)
  else pendingCandleSpacings.set(ctx.chart,defaultSpacing)
  if(saved?.version!==VIEWPORT_VERSION){
    const frame=()=>renderers.get(ctx.chart)?.frameRecentCandles()
    frame()
    const off=ctx.chart.on('load:end',()=>{off();frame()})
    return
  }
  const viewport=saved.viewport
  if(viewport&&(isPriceChart(saved.style)||isTickTimeframe(saved.timeframe)||viewport.rightOffset>=0)&&Number.isFinite(viewport.barSpacing)&&viewport.barSpacing>0&&viewport.barSpacing<=10000&&Number.isFinite(viewport.rightOffset)){
    const restore=()=>{if(ctx.chart.renderer.get('priceStyle')===saved.style&&(!isTickTimeframe(saved.timeframe)||ctx.chart.market.timeframe===saved.timeframe))(ctx.chart.renderer.get('opentrading.priceTimeline') as PriceTimeline|undefined)?.restore({...viewport,rightOffset:viewport.rightOffset>=0?Math.max(6,viewport.rightOffset):viewport.rightOffset})}
    restore();const off=ctx.chart.on('load:end',()=>{off();restore()});return
  }
  const range=saved.range
  if(!range||!Number.isFinite(range.from)||!Number.isFinite(range.to)||range.to<=range.from)return
  const restore=()=>{
    const renderer=renderers.get(ctx.chart)
    // New historical views explicitly opt out. Older range-only layouts open
    // at the live edge so an elapsed session cannot hide the current candle.
    const followLatest=saved.followLatest!==false
    if(renderer)renderer.restoreViewport(range,followLatest)
    else{
      ctx.chart.setVisibleRange(range)
      if(followLatest)(ctx.chart.renderer.get('opentrading.viewport') as {setRightMargin:(bars:number)=>void}|null)?.setRightMargin(6)
    }
  }
  restore()
  const off=ctx.chart.on('load:end',()=>{off();restore()})
}})
export function markScript(chart:Vela,id:string,scriptId:string,version:number,libraries?:PineLibrarySources) {
  let map=sources.get(chart)
  if(!map){map=new Map();sources.set(chart,map)}
  const source=chart.indicators().find(item=>item.id===id)?.source
  map.set(id,{scriptId,version,libraries:libraries??(source?rememberedPineLibraries(id,source):undefined)})
  bindIndicatorPreferences(chart,id,scriptId)
}
export function findScriptIndicators(chart: Vela, scriptId: string) {
  const bindings = sources.get(chart)
  return chart.indicators().filter(handle => handle.source !== undefined && bindings?.get(handle.id)?.scriptId === scriptId)
}
registerStatePersistence({key:'opentrading.pine',scope:'cell',serialize:ctx=>ctx.chart.indicators().filter(h=>h.source).map(h=>({
  id:h.id,name:h.title,script:h.source,language:'pine',inputs:h.inputValues(),props:h.propValues(),hidden:!h.visible,libraries:rememberedPineLibraries(h.id,h.source!),...sources.get(ctx.chart)?.get(h.id),
})),restore:(payload,ctx)=>{
  if(!Array.isArray(payload))return
  for(const item of payload){
    if(!item||typeof item.script!=='string'||typeof item.id!=='string')continue
    try{
      checkPine(item.script,item.libraries??{});rememberPineLibraries(item.id,item.script,item.libraries??{})
      const preferred=item.scriptId?preferredPineSettings(item.scriptId,findScriptIndicators(ctx.chart,item.scriptId).length):undefined
      ctx.addIndicator({...item,inputs:{...item.inputs,...preferred?.inputs},props:{...item.props,...preferred?.props}} as ExternalIndicatorEntry)
      markScript(ctx.chart,item.id,item.scriptId,item.version,item.libraries)
    }
    catch(error){console.error('Pine 恢复失败',error)}
  }
}})

// Vela stores one drawings document per cell. Keep an explicit market dictionary
// so changing a cell's instrument never carries the previous instrument's lines.
export function installMarketDrawings(workspace:VelaWorkspace,onChange:()=>void,enabled:()=>boolean=()=>false,onViewport=onChange) {
  const attached=new WeakSet<Vela>()
  const maps=new Map<string,Record<string,unknown>>()
  const owners=new WeakMap<Vela,string>()
  const restoring=new WeakSet<Vela>()
  const sync=createDrawingSync(workspace,{
    enabled,ready:cell=>!restoring.has(cell.chart),changed:onChange,
    read:(cell,market)=>{
      const identity=velaSymbol(market),owner=owners.get(cell.chart)??velaSymbol(fromVela(cell.symbol))
      return owner===identity?cell.chart.drawings.toJSON():maps.get(cell.id)?.[identity] as DrawingsDocument|undefined
    },
    markets:cell=>[...new Set([...(Object.keys(maps.get(cell.id)??{})).map(fromVela),fromVela(cell.symbol)])],
    write:(cell,market,document)=>{
      const identity=velaSymbol(market),owner=owners.get(cell.chart)??velaSymbol(fromVela(cell.symbol)),map=maps.get(cell.id)??{}
      map[identity]=document;maps.set(cell.id,map)
      if(owner!==identity)return
      const previous=cell.chart.drawings.all(),ids=new Set(previous.map(item=>item.id))
      cell.history.silently(()=>{
        if(document.drawings.some(item=>!ids.has(item.id)))cell.chart.drawings.fromJSON(document)
        else {
          for(const old of previous)if(!document.drawings.some(item=>item.id===old.id))cell.chart.drawings.remove(old.id)
          for(const item of document.drawings)if(JSON.stringify(previous.find(old=>old.id===item.id))!==JSON.stringify(item))cell.chart.drawings.update(item.id,item)
        }
      })
    },
  })
  const dispose=registerStatePersistence({key:'opentrading.marketDrawings',scope:'cell',
    serialize:ctx=>{
      const market=owners.get(ctx.chart)??ctx.chart.market.symbol??'',map=maps.get(ctx.cellId)??{}
      map[market]=ctx.chart.drawings.toJSON();maps.set(ctx.cellId,map)
      return {version:2,activeSymbol:market,markets:map}
    },restore:(payload,ctx)=>{
      if(payload&&typeof payload==='object'&&!Array.isArray(payload)){
        const value=payload as {version?:number;activeSymbol?:string;markets?:Record<string,unknown>}
        maps.set(ctx.cellId,value.version===2?value.markets??{}:payload as Record<string,unknown>)
        if(value.activeSymbol)owners.set(ctx.chart,value.activeSymbol)
        // applyState restores drawings before it switches the cell's market.
        // Those drawings already belong to the incoming document, not the old cell.
        restoring.add(ctx.chart)
        queueMicrotask(()=>restoring.delete(ctx.chart))
      }
    }})
  const setup=()=>{
    for(const cell of workspace.cells()){
      if(attached.has(cell.chart))continue
      attached.add(cell.chart)
      const chart=cell.chart
      chart.on('viewport:changed',onViewport)
      if(!owners.has(chart))owners.set(chart,cell.symbol)
      chart.on('load:start',event=>{
        const identity = velaSymbol(fromVela(event.symbol))
        if(restoring.has(chart)){owners.set(chart,identity);restoring.delete(chart);return}
        const current=owners.get(chart)!
        if(identity===current)return
        const map=maps.get(cell.id)??{}
        map[current]=chart.drawings.toJSON()
        maps.set(cell.id,map)
        owners.set(chart,identity)
        restoring.add(chart)
        try {chart.drawings.fromJSON(map[identity]??{version:1,drawings:[]})} finally {restoring.delete(chart)}
      })
      chart.on('load:end',event=>{
        restoring.delete(chart);owners.set(chart,velaSymbol(fromVela(event.symbol)))
        onChange()
        sync.refresh()
      })
      // Vela updates the object panel's market label on this event but does not
      // repaint its rows. Clearing the old selection uses its public refresh path.
      chart.on('market:changed',()=>chart.drawings.select(null))
    }
  }
  setup()
  const off=workspace.on('cell:created',setup)
  const close=()=>{off();dispose();sync.dispose()}
  close.synchronize=sync.refresh
  return close
}
