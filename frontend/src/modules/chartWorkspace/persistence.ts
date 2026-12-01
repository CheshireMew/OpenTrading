import type { Vela,VisibleRange } from '@luxalgo/vela'
import { registerStatePersistence, type ExternalIndicatorEntry } from '@luxalgo/vela/plugin'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { checkPine } from './pineCompatibility.mjs'
import { WorkspaceRenderer, type WorkspacePriceScale } from './chartPresentation'
import { fromVela, velaSymbol } from './provider'

const sources = new WeakMap<Vela,Map<string,{scriptId?:string;version?:number}>>()
const VIEWPORT_VERSION = 5
const renderers = new WeakMap<Vela, WorkspaceRenderer>()
const priceScaleOwners = new WeakMap<Vela, string>()
export function bindWorkspaceRenderer(chart: Vela, host: HTMLElement) {
  const renderer = WorkspaceRenderer.forHost(host)
  if (!renderer || renderers.has(chart)) return
  renderers.set(chart, renderer)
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
  // A renderer still alive during hot reload has not received the new default.
  // Do not mark its old wide viewport as migrated when that instance saves.
  return renderer?.hasReadableViewport?{version:VIEWPORT_VERSION,range}:range
},restore:(payload,ctx)=>{
  // Replace old, overly wide startup views once. Subsequent user zoom/pan
  // choices use the versioned payload and restore exactly as saved.
  const saved=payload as {version?:number;range?:VisibleRange}|null
  if(saved?.version!==VIEWPORT_VERSION){
    const frame=()=>renderers.get(ctx.chart)?.frameRecentCandles()
    frame()
    const off=ctx.chart.on('load:end',()=>{off();frame()})
    return
  }
  const range=saved.range
  if(!range||!Number.isFinite(range.from)||!Number.isFinite(range.to)||range.to<=range.from)return
  const restore=()=>{
    const renderer=renderers.get(ctx.chart)
    if(renderer)renderer.restoreViewport(range)
    else ctx.chart.setVisibleRange(range)
  }
  restore()
  const off=ctx.chart.on('load:end',()=>{off();restore()})
}})
export function markScript(chart:Vela,id:string,scriptId:string,version:number) {
  let map=sources.get(chart)
  if(!map){map=new Map();sources.set(chart,map)}
  map.set(id,{scriptId,version})
}
registerStatePersistence({key:'opentrading.pine',scope:'cell',serialize:ctx=>ctx.chart.indicators().filter(h=>h.source).map(h=>({
  id:h.id,name:h.title,script:h.source,language:'pine',inputs:h.inputValues(),props:h.propValues(),hidden:!h.visible,...sources.get(ctx.chart)?.get(h.id),
})),restore:(payload,ctx)=>{
  if(!Array.isArray(payload))return
  for(const item of payload){
    if(!item||typeof item.script!=='string'||typeof item.id!=='string')continue
    try{checkPine(item.script);ctx.addIndicator(item as ExternalIndicatorEntry);markScript(ctx.chart,item.id,item.scriptId,item.version)}
    catch(error){console.error('Pine 恢复失败',error)}
  }
}})

// Vela stores one drawings document per cell. Keep an explicit market dictionary
// so changing a cell's instrument never carries the previous instrument's lines.
export function installMarketDrawings(workspace:VelaWorkspace,onChange:()=>void) {
  const attached=new WeakSet<Vela>()
  const maps=new Map<string,Record<string,unknown>>()
  const owners=new WeakMap<Vela,string>()
  const restoring=new WeakSet<Vela>()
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
      chart.on('viewport:changed',onChange)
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
        chart.drawings.fromJSON(map[identity]??{version:1,drawings:[]})
      })
      chart.on('load:end',event=>{
        restoring.delete(chart);owners.set(chart,velaSymbol(fromVela(event.symbol)))
        onChange()
      })
      // Vela updates the object panel's market label on this event but does not
      // repaint its rows. Clearing the old selection uses its public refresh path.
      chart.on('market:changed',()=>chart.drawings.select(null))
    }
  }
  setup()
  const off=workspace.on('cell:created',setup)
  return ()=>{off();dispose()}
}
