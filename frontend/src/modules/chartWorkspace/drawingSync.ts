import type { DrawingsDocument, SerializedDrawing, Vela } from '@luxalgo/vela'
import type { ChartCell, VelaWorkspace } from '@luxalgo/vela/workspace'
import { registerStatePersistence } from '@luxalgo/vela/plugin'
import { fromVela } from './marketIdentity'

const LINK = '__opentradingSync', REVISION = '__opentradingRevision'
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const linkOf = (drawing: SerializedDrawing) => typeof drawing.props?.[LINK] === 'string' ? drawing.props[LINK] as string : undefined

/** Link identities live in the drawings themselves; edits/removal keep working
 * after reload and while a peer chart temporarily shows another instrument. */
export function createDrawingSync(workspace: VelaWorkspace, deps: {
  enabled: () => boolean; ready: (cell: ChartCell) => boolean; changed: () => void
  read: (cell: ChartCell, market: string) => DrawingsDocument | undefined
  write: (cell: ChartCell, market: string, document: DrawingsDocument) => void
  markets: (cell: ChartCell) => string[]
}) {
  const tombstones = new Set<string>(), attached = new Map<string, {chart: Vela; off: (() => void)[]}>()
  const known = new WeakMap<Vela, Map<string, {link: string; market: string}>>()
  let busy = false, revision = Date.now(), disposed = false
  const persistence = registerStatePersistence({key:'opentrading.drawingSync',scope:'global',
    serialize: () => ({version:1,tombstones:[...tombstones]}),
    restore: payload => {
      tombstones.clear()
      const saved=payload as {version?:number;tombstones?:unknown[]}|undefined
      if(saved?.version===1&&Array.isArray(saved.tombstones))for(const id of saved.tombstones)if(typeof id==='string')tombstones.add(id)
    },
  })
  function remember(cell: ChartCell, market: string, drawing: SerializedDrawing) {
    const link=linkOf(drawing)
    if(!link)return
    const savedRevision=Number(drawing.props?.[REVISION])
    if(Number.isFinite(savedRevision))revision=Math.max(revision,savedRevision)
    let map=known.get(cell.chart);if(!map){map=new Map();known.set(cell.chart,map)}
    map.set(drawing.id,{link,market})
  }
  function paneKey(cell: ChartCell, paneId: string) {
    const pane=cell.chart.panes.list().find(item=>item.id===paneId)
    if(!pane||pane.kind==='price')return 'price'
    const handles=cell.chart.indicators()
    return JSON.stringify(pane.indicators.map(item=>{
      const handle=handles.find(handle=>handle.id===item.id)
      return handle?[handle.nativeType??handle.source,handle.inputValues()]:['unknown',item.id]
    }).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))))
  }
  function targetPane(origin: ChartCell, target: ChartCell, drawing: SerializedDrawing) {
    const key=paneKey(origin,drawing.paneId)
    return target.chart.panes.list().find(pane=>paneKey(target,pane.id)===key)?.id
  }
  function propagate(origin: ChartCell, market: string, drawing: SerializedDrawing) {
    const link=linkOf(drawing)!
    for(const cell of workspace.cells()) {
      if(cell===origin)continue
      const document=deps.read(cell,market), paneId=targetPane(origin,cell,drawing)
      if(!document||!paneId)continue
      const existing=document.drawings.find(item=>linkOf(item)===link)
      const next={...copy(drawing),id:existing?.id??crypto.randomUUID(),paneId}
      deps.write(cell,market,{...document,drawings:[...document.drawings.filter(item=>linkOf(item)!==link),next]})
      remember(cell,market,next)
    }
  }
  function edit(cell: ChartCell, id: string, created=false) {
    if(busy||disposed||!deps.ready(cell))return
    const market=fromVela(cell.symbol), document=deps.read(cell,market), drawing=document?.drawings.find(item=>item.id===id)
    if(!document||!drawing)return
    const previous=known.get(cell.chart)?.get(id), linked=linkOf(drawing)??previous?.link
    if(!deps.enabled()&&!linked)return
    busy=true
    try {
      const link=created?crypto.randomUUID():linked??crypto.randomUUID()
      revision=Math.max(revision+1,Number(drawing.props?.[REVISION]??0)+1,Date.now())
      const next={...drawing,props:{...drawing.props,[LINK]:link,[REVISION]:revision}}
      deps.write(cell,market,{...document,drawings:document.drawings.map(item=>item.id===id?next:item)})
      remember(cell,market,next)
      if(deps.enabled())propagate(cell,market,next)
      deps.changed()
    } finally {busy=false}
  }
  function remove(cell: ChartCell,id: string) {
    if(busy||disposed||!deps.ready(cell)||!deps.enabled())return
    const saved=known.get(cell.chart)?.get(id)
    if(!saved)return
    busy=true
    try {
      tombstones.add(saved.link)
      for(const target of workspace.cells())for(const market of deps.markets(target)) {
        const document=deps.read(target,market)
        if(document?.drawings.some(drawing=>linkOf(drawing)===saved.link))
          deps.write(target,market,{...document,drawings:document.drawings.filter(drawing=>linkOf(drawing)!==saved.link)})
      }
      known.get(cell.chart)?.delete(id);deps.changed()
    } finally {busy=false}
  }
  function refresh() {
    if(busy||disposed||!deps.enabled())return
    busy=true
    try {
      const newest=new Map<string,{cell:ChartCell;market:string;drawing:SerializedDrawing}>()
      for(const cell of workspace.cells()) {
        if(!deps.ready(cell))continue
        const market=fromVela(cell.symbol),document=deps.read(cell,market)
        if(!document)continue
        const drawings:SerializedDrawing[]=[]
        for(let drawing of document.drawings) {
          let link=linkOf(drawing)
          if(link&&tombstones.has(link))continue
          if(!link){link=crypto.randomUUID();revision=Math.max(revision+1,Date.now());drawing={...drawing,props:{...drawing.props,[LINK]:link,[REVISION]:revision}}}
          drawings.push(drawing);remember(cell,market,drawing)
          const current=newest.get(link)
          if(!current||Number(drawing.props?.[REVISION]??0)>Number(current.drawing.props?.[REVISION]??0))newest.set(link,{cell,market,drawing})
        }
        deps.write(cell,market,{...document,drawings})
      }
      for(const {cell,market,drawing} of newest.values())propagate(cell,market,drawing)
      deps.changed()
    } finally {busy=false}
  }
  function attach() {
    for(const [id,state] of attached)if(!workspace.cells().some(cell=>cell.id===id&&cell.chart===state.chart)){state.off.forEach(off=>off());attached.delete(id)}
    for(const cell of workspace.cells())if(!attached.has(cell.id))attached.set(cell.id,{chart:cell.chart,off:[
      cell.chart.on('drawing:created',({id})=>edit(cell,id,true)),
      cell.chart.on('drawing:edited',({id})=>edit(cell,id)),
      cell.chart.on('drawing:removed',({id})=>remove(cell,id)),
      cell.chart.on('drawing:draft',({doc})=>{
        if(!deps.enabled())return
        for(const target of workspace.cells())if(target!==cell&&fromVela(target.symbol)===fromVela(cell.symbol)) {
          const paneId=doc?targetPane(cell,target,doc):undefined
          target.chart.drawings.setExternalGhost(doc&&paneId?{...doc,paneId}:null)
        }
      }),
    ]})
  }
  attach()
  const created=workspace.on('cell:created',attach),destroyed=workspace.on('cell:destroyed',attach)
  return {refresh,dispose(){disposed=true;created();destroyed();persistence();for(const state of attached.values())state.off.forEach(off=>off());attached.clear()}}
}
