import { drawingTypes, registerDrawingType, type Drawing, type DrawingStyle, type DrawingTypeKey, type Projector, type SerializedDrawing, type VelaTheme } from '@luxalgo/vela'
import { extendDrawingVisibility } from './drawingVisibility'
import { cw } from './locale'
import {profileTradeLimit,type TradeProfileResult,type TradeProfileState} from './tradeVolumeProfile.mjs'

export const FIXED_PROFILE_DATA = 'opentrading.fixed-profiles'
export type FixedProfileReader = {
  read: (id: string, from: number, to: number, main: readonly ProfileBar[]) => readonly ProfileBar[]
  real?: (id:string,from:number,to:number,main:readonly ProfileBar[],settings:ProfileSettings)=>TradeProfileResult|undefined
  state?: (id: string) => TradeProfileState
}
export type ProfileSettings={rows:number;valueAreaPct:number;profileSource?:string;maxTrades?:number;showDevelopingPoc?:boolean;showDevelopingVa?:boolean}
type ProfileBar = { time: number; open: number; high: number; low: number; close: number; volume?: number }
type WorkspaceProjector = Projector & { fixedProfiles?: FixedProfileReader }
export type Midline = { enabled: boolean; color: string; width: number; lineStyle: DrawingStyle['lineStyle']; ratio?: number }
export type ChannelLevel = Midline & { ratio: number }
export type DrawingExtension = 'none' | 'left' | 'right' | 'both'
export type ExtendedDrawing = Drawing & {
  midline: Midline
  channelLevels: ChannelLevel[]
  extend: DrawingExtension
  paintWorkspace?: (ctx: CanvasRenderingContext2D, proj: Projector) => void
  paintWorkspaceShape?: (ctx: CanvasRenderingContext2D, proj: Projector) => void
}
const extended = new WeakSet<object>()
const MIDLINE_TYPES: DrawingTypeKey[] = ['parallelchannel', 'box', 'datepricerange', 'pricerange' as DrawingTypeKey]

function midlineStyle(value: unknown, color: string, enabled = false): Midline {
  const saved = value && typeof value === 'object' ? value as Partial<Midline> : {}
  return { enabled: typeof saved.enabled === 'boolean' ? saved.enabled : enabled, color: typeof saved.color === 'string' ? saved.color : color,
    width: typeof saved.width === 'number' && Number.isFinite(saved.width) ? Math.max(1, Math.min(4, saved.width)) : 1,
    lineStyle: saved.lineStyle === 'solid' || saved.lineStyle === 'dotted' ? saved.lineStyle : 'dashed',
    ratio: typeof saved.ratio === 'number' && Number.isFinite(saved.ratio) ? saved.ratio : .5 }
}

export function channelLevelEntries(drawing: ExtendedDrawing) {
  return [
    ...drawing.channelLevels.slice(0, 3).map((level, i) => ({ path: `channelLevels.${i}`, level, boundary: i === 1 })),
    { path: 'midline', level: drawing.midline as ChannelLevel, boundary: false },
    ...drawing.channelLevels.slice(3).map((level, i) => ({ path: `channelLevels.${i + 3}`, level, boundary: i === 1 })),
  ]
}

type Segment = [number, number, number, number]
function extendSegment(segment: Segment, extend: DrawingExtension, width: number): Segment {
  const [x1, y1, x2, y2] = segment
  if (extend === 'none' || Math.abs(x2 - x1) < 1e-8) return segment
  const left = Math.min(x1, x2), right = Math.max(x1, x2), slope = (y2 - y1) / (x2 - x1)
  const a = extend === 'left' || extend === 'both' ? Math.min(0, left) : left
  const b = extend === 'right' || extend === 'both' ? Math.max(width, right) : right
  return [a, y1 + (a - x1) * slope, b, y1 + (b - x1) * slope]
}

function channelSegment(drawing: Pick<Drawing, 'anchors' | 'paneId'>, proj: Projector, ratio: number): Segment | null {
  const [a, b, c] = drawing.anchors
  if (!a || !b || !c) return null
  const offset = c.price - (a.price + b.price) / 2
  const y1 = proj.yOf(a.price + offset * ratio, drawing.paneId), y2 = proj.yOf(b.price + offset * ratio, drawing.paneId)
  return y1 === null || y2 === null ? null : [proj.xOf(a.time,a), y1, proj.xOf(b.time,b), y2]
}

function stroke(ctx: CanvasRenderingContext2D, segment: Segment, style: Midline) {
  ctx.save(); ctx.strokeStyle = style.color; ctx.lineWidth = style.width
  ctx.setLineDash(style.lineStyle === 'solid' ? [] : style.lineStyle === 'dotted' ? [1, 3] : [5, 4])
  ctx.beginPath(); ctx.moveTo(segment[0], segment[1]); ctx.lineTo(segment[2], segment[3]); ctx.stroke(); ctx.restore()
}

function nearSegment(x: number, y: number, segment: Segment, tolerance: number) {
  const [x1, y1, x2, y2] = segment, dx = x2 - x1, dy = y2 - y1, length = dx * dx + dy * dy
  const t = length ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / length)) : 0
  return Math.hypot(x - x1 - t * dx, y - y1 - t * dy) <= tolerance
}

/** Resolve the midpoint in price coordinates, including on logarithmic/inverted axes. */
export function midlinePoints(drawing: Pick<Drawing, 'type' | 'anchors' | 'paneId'>, proj: Projector): [number, number, number, number] | null {
  const [a, b] = drawing.anchors
  if (!a || !b) return null
  let p1: number, p2: number
  if (drawing.type === 'parallelchannel') {
    return channelSegment(drawing, proj, (drawing as ExtendedDrawing).midline?.ratio ?? .5)
  } else p1 = p2 = (a.price + b.price) / 2
  const y1 = proj.yOf(p1, drawing.paneId), y2 = proj.yOf(p2, drawing.paneId)
  if (y1 === null || y2 === null) return null
  return [proj.xOf(a.time,a), y1, proj.xOf(b.time,b), y2]
}

function extendMidline(drawing: Drawing, init: Partial<SerializedDrawing>) {
  const item = drawing as ExtendedDrawing
  item.midline = midlineStyle(init.props?.midline, drawing.style.lineColor, drawing.type === 'parallelchannel' && init.createdAt === undefined)
  const serialize = drawing.serialize.bind(drawing), applyProps = drawing.applyProps.bind(drawing)
  const schema = drawing.schema.bind(drawing), hitTest = drawing.hitTest.bind(drawing)
  drawing.serialize = () => { const doc = serialize(); return { ...doc, props: { ...doc.props, midline: { ...item.midline } } } }
  drawing.applyProps = props => { applyProps(props); item.midline = midlineStyle(props.midline, drawing.style.lineColor) }
  drawing.schema = () => ({ ...schema(), fields: [...schema().fields,
    { path: 'midline.enabled', label: 'Midline', kind: 'boolean', group: 'line' },
    { path: 'midline.color', label: 'Midline color', kind: 'color', group: 'line' },
    { path: 'midline.width', label: 'Midline width', kind: 'number', min: 1, max: 4, step: 1, group: 'line' },
    { path: 'midline.lineStyle', label: 'Midline style', kind: 'lineStyle', group: 'line' },
  ] })
  item.paintWorkspace = (ctx, proj) => {
    if (!item.midline.enabled) return
    const points = midlinePoints(drawing, proj)
    if (!points) return
    stroke(ctx, extendSegment(points, item.extend ?? 'none', proj.width), item.midline)
  }
  drawing.hitTest = (x, y, proj, tolerance) => {
    if (hitTest(x, y, proj, tolerance)) return true
    const points = item.midline.enabled ? midlinePoints(drawing, proj) : null
    if (!points) return false
    return nearSegment(x, y, extendSegment(points, item.extend ?? 'none', proj.width), tolerance + item.midline.width / 2)
  }
  return drawing
}

function extendShape(drawing: Drawing, init: Partial<SerializedDrawing>) {
  const item = drawing as ExtendedDrawing
  const readExtension = (value: unknown): DrawingExtension => value === 'left' || value === 'right' || value === 'both' ? value : 'none'
  item.extend = readExtension(init.props?.extend)
  const serialize = drawing.serialize.bind(drawing), applyProps = drawing.applyProps.bind(drawing), schema = drawing.schema.bind(drawing)
  const extent = drawing.timeExtent.bind(drawing)
  drawing.timeExtent = () => item.extend === 'none' ? extent() : null
  drawing.serialize = () => { const doc = serialize(); return { ...doc, props: { ...doc.props, extend: item.extend } } }
  drawing.applyProps = props => { applyProps(props); item.extend = readExtension(props.extend) }
  drawing.schema = () => ({ ...schema(), fields: [...schema().fields,
    { path: 'extend', label: 'Extend', kind: 'select', group: 'behavior', options: [
      { value: 'none', label: "Don't extend" }, { value: 'left', label: 'Extend left' },
      { value: 'right', label: 'Extend right' }, { value: 'both', label: 'Extend both' },
    ] },
  ] })
  if (drawing.type === 'box') {
    const rect = (proj: Projector) => {
      const [a, b] = drawing.handlePoints(proj)
      if (!a || !b) return null
      const left = item.extend === 'left' || item.extend === 'both', right = item.extend === 'right' || item.extend === 'both'
      return { x1: left ? Math.min(0, a[0], b[0]) : Math.min(a[0], b[0]), y1: Math.min(a[1], b[1]),
        x2: right ? Math.max(proj.width, a[0], b[0]) : Math.max(a[0], b[0]), y2: Math.max(a[1], b[1]), left, right }
    }
    item.paintWorkspaceShape = (ctx, proj) => {
      const r = rect(proj)
      if (!r) return
      ctx.save()
      if (drawing.style.fillColor) { ctx.fillStyle = drawing.style.fillColor; ctx.fillRect(r.x1, r.y1, r.x2 - r.x1, r.y2 - r.y1) }
      ctx.strokeStyle = drawing.style.lineColor; ctx.lineWidth = drawing.style.lineWidth
      ctx.setLineDash(drawing.style.lineStyle === 'solid' ? [] : drawing.style.lineStyle === 'dotted' ? [1, 3] : [5, 4])
      ctx.beginPath(); ctx.moveTo(r.x1, r.y1); ctx.lineTo(r.x2, r.y1); ctx.moveTo(r.x1, r.y2); ctx.lineTo(r.x2, r.y2)
      if (!r.left) { ctx.moveTo(r.x1, r.y1); ctx.lineTo(r.x1, r.y2) }
      if (!r.right) { ctx.moveTo(r.x2, r.y1); ctx.lineTo(r.x2, r.y2) }
      ctx.stroke(); ctx.restore()
    }
    drawing.hitTest = (x, y, proj, tolerance) => {
      const r = rect(proj)
      if (!r) return false
      if (drawing.style.fillColor && drawing.style.fillColor !== 'transparent' && x >= r.x1 && x <= r.x2 && y >= r.y1 && y <= r.y2) return true
      const segments: Segment[] = [[r.x1, r.y1, r.x2, r.y1], [r.x1, r.y2, r.x2, r.y2]]
      if (!r.left) segments.push([r.x1, r.y1, r.x1, r.y2])
      if (!r.right) segments.push([r.x2, r.y1, r.x2, r.y2])
      const middle = item.midline.enabled ? midlinePoints(drawing, proj) : null
      if (middle) segments.push(extendSegment(middle, item.extend, proj.width))
      return segments.some(segment => nearSegment(x, y, segment, tolerance))
    }
  }
  if (drawing.type === 'parallelchannel') extendChannel(item, init)
  return drawing
}

function extendChannel(item: ExtendedDrawing, init: Partial<SerializedDrawing>) {
  const defaults = () => [-.25, 0, .25, .75, 1, 1.25].map((ratio): ChannelLevel => ({ ratio, enabled: ratio === 0 || ratio === 1,
    color: item.style.lineColor, width: item.style.lineWidth, lineStyle: item.style.lineStyle }))
  const readLevels = (value: unknown) => defaults().map((fallback, i) => {
    const saved = Array.isArray(value) && value[i] && typeof value[i] === 'object' ? value[i] as Partial<ChannelLevel> : {}
    return { ...midlineStyle({ ...fallback, ...saved }, fallback.color), ratio: typeof saved.ratio === 'number' && Number.isFinite(saved.ratio) ? saved.ratio : fallback.ratio,
      enabled: i === 1 || i === 4 || (saved.enabled ?? fallback.enabled) }
  })
  item.channelLevels = readLevels(init.props?.channelLevels)
  const serialize = item.serialize.bind(item), applyProps = item.applyProps.bind(item), applySettings = item.applySettings.bind(item), schema = item.schema.bind(item)
  item.serialize = () => { const doc = serialize(); return { ...doc, props: { ...doc.props, channelLevels: item.channelLevels.map(level => ({ ...level })) } } }
  item.applyProps = props => { applyProps(props); item.channelLevels = readLevels(props.channelLevels) }
  item.applySettings = patch => {
    applySettings(patch)
    for (const [field, path] of [['color', 'style.lineColor'], ['width', 'style.lineWidth'], ['lineStyle', 'style.lineStyle']] as const) {
      if (patch[path] !== undefined) for (const level of item.channelLevels) Object.assign(level, { [field]: patch[path] })
    }
  }
  item.schema = () => ({ ...schema(), fields: [...schema().fields, ...channelLevelEntries(item).flatMap(({ path }) => [
    { path: `${path}.ratio`, label: 'Level', kind: 'number' as const, group: 'line' as const },
    ...(path === 'midline' ? [] : [
      { path: `${path}.enabled`, label: 'Enabled', kind: 'boolean' as const, group: 'line' as const },
      { path: `${path}.color`, label: 'Color', kind: 'color' as const, group: 'line' as const },
      { path: `${path}.width`, label: 'Width', kind: 'number' as const, group: 'line' as const },
      { path: `${path}.lineStyle`, label: 'Line style', kind: 'lineStyle' as const, group: 'line' as const },
    ]),
  ])] })
  const geometry = (proj: Projector) => {
    const a = channelSegment(item, proj, 0), b = channelSegment(item, proj, 1)
    if (!a || !b) return null
    const lower = extendSegment(a, item.extend, proj.width), upper = extendSegment(b, item.extend, proj.width)
    const levels = channelLevelEntries(item).filter(({ level }) => level.enabled).flatMap(({ level, path }) => {
      const segment = channelSegment(item, proj, level.ratio)
      return segment ? [{ level, path, segment: extendSegment(segment, item.extend, proj.width) }] : []
    })
    return { levels, fill: [[lower[0], lower[1]], [lower[2], lower[3]], [upper[2], upper[3]], [upper[0], upper[1]]] }
  }
  Object.assign(item, { geometry: (proj: Projector) => {
    const g = geometry(proj)
    return g ? { segments: g.levels.map(level => level.segment), fill: g.fill } : null
  } })
  item.paintWorkspaceShape = (ctx, proj) => {
    const g = geometry(proj)
    if (!g) return
    if (item.style.fillColor) {
      ctx.save(); ctx.fillStyle = item.style.fillColor; ctx.beginPath(); ctx.moveTo(g.fill[0]![0]!, g.fill[0]![1]!)
      for (const point of g.fill.slice(1)) ctx.lineTo(point[0]!, point[1]!)
      ctx.closePath(); ctx.fill(); ctx.restore()
    }
    for (const entry of g.levels) if (entry.path !== 'midline') stroke(ctx, entry.segment, entry.level)
  }
}

function extendProfile(drawing: Drawing,init:{props?:Record<string,unknown>}) {
  const profile = drawing as Drawing & {
    frvp:ProfileSettings
    compute:(proj:WorkspaceProjector)=>unknown
    cachedRange:{min:number;max:number}|null
    barsInSpan: (proj: Projector) => readonly ProfileBar[] | null
    layout: (proj: Projector) => { profile: { maxTotal: number } } | null
    paintWorkspaceEmpty: (ctx: CanvasRenderingContext2D, proj: WorkspaceProjector, theme: VelaTheme) => void
  }
  const initial=init.props as Partial<ProfileSettings>|undefined
  const setSource=(settings?:Partial<ProfileSettings>)=>{profile.frvp.profileSource=settings?.profileSource==='trades'?'trades':'candles';profile.frvp.maxTrades=profileTradeLimit(settings?.maxTrades)}
  setSource(initial)
  const serialize=drawing.serialize.bind(drawing),applyProps=drawing.applyProps.bind(drawing),schema=drawing.schema.bind(drawing),compute=profile.compute.bind(profile)
  drawing.serialize=()=>{const doc=serialize();return {...doc,props:{...doc.props,profileSource:profile.frvp.profileSource,maxTrades:profile.frvp.maxTrades}}}
  drawing.applyProps=props=>{const previous={profileSource:profile.frvp.profileSource,maxTrades:profile.frvp.maxTrades};applyProps(props);setSource({...previous,...props as Partial<ProfileSettings>})}
  drawing.schema=()=>({...schema(),fields:[...schema().fields,
    {path:'frvp.profileSource',label:'Volume source',kind:'select',group:'behavior',options:[{value:'candles',label:'Candles (estimated)'},{value:'trades',label:'Trades (aggressor)'}]},
    {path:'frvp.maxTrades',label:'Maximum trades',kind:'number',group:'behavior',min:1,max:3000000,step:1000},
  ]})
  profile.compute=proj=>{
    if(profile.frvp.profileSource!=='trades')return compute(proj)
    const [a,b]=drawing.anchors
    if(!a||!b)return null
    const from=Math.min(a.time,b.time),to=Math.max(a.time,b.time)
    const result=proj.fixedProfiles?.real?.(drawing.id,from,to,proj.barsInRange?.(from,to,a,b)??[],profile.frvp)
    if(!result){profile.cachedRange=null;return null}
    const p=result.profile,min=p.rows[0]!.price
    profile.cachedRange={min,max:min+p.rowHeight*p.rows.length}
    return {...result,profile:{...p,min,rowH:p.rowHeight,maxTotal:p.maxVolume}}
  }
  profile.barsInSpan = (proj: WorkspaceProjector) => {
    const [a, b] = drawing.anchors
    if (!a || !b || !proj.fixedProfiles) return null
    const from = Math.min(a.time, b.time), to = Math.max(a.time, b.time)
    return proj.fixedProfiles.read(drawing.id, from, to, proj.barsInRange?.(from, to,a,b) ?? [])
  }
  const layout = profile.layout.bind(profile), bounds = profile.bounds.bind(profile), hitTest = profile.hitTest.bind(profile)
  let empty = false
  profile.layout = proj => { const result = layout(proj); empty = !result || result.profile.maxTotal <= 0; return empty ? null : result }
  const frame = (proj: Projector) => {
    const [a, b] = drawing.anchors
    if (!a || !b) return null
    const bars = proj.barsInRange?.(Math.min(a.time, b.time), Math.max(a.time, b.time),a,b) ?? []
    let high = Math.max(a.price, b.price), low = Math.min(a.price, b.price)
    if (bars.length) { high = -Infinity; low = Infinity; for (const bar of bars) { high = Math.max(high, bar.high); low = Math.min(low, bar.low) } }
    const y1 = proj.yOf(high, drawing.paneId), y2 = proj.yOf(low, drawing.paneId)
    if (y1 === null || y2 === null) return null
    const x1 = proj.xOf(a.time,a), x2 = proj.xOf(b.time,b)
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.max(1, Math.abs(x2 - x1)), h: Math.max(20, Math.abs(y2 - y1)) }
  }
  profile.bounds = proj => bounds(proj) ?? frame(proj)
  profile.hitTest = (x, y, proj, tolerance) => {
    if (hitTest(x, y, proj, tolerance)) return true
    const rect = empty ? frame(proj) : null
    return !!rect && x >= rect.x - tolerance && x <= rect.x + rect.w + tolerance && y >= rect.y - tolerance && y <= rect.y + rect.h + tolerance
  }
  profile.paintWorkspaceEmpty = (ctx, proj, theme) => {
    const rect = frame(proj)
    if (!rect) return
    const state = proj.fixedProfiles?.state?.(drawing.id) ?? 'loading'
    ctx.save(); ctx.strokeStyle = theme.textColor; ctx.globalAlpha *= .45; ctx.lineWidth = 1; ctx.setLineDash([4, 4])
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h); ctx.globalAlpha = 1; ctx.setLineDash([])
    ctx.font = `12px ${theme.fontFamily}`; ctx.fillStyle = theme.textColor; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
    const message = profile.frvp.profileSource==='trades'?cw('profileTrades'+state):cw(state === 'loading' ? 'fixedProfileLoading' : state === 'error' ? 'fixedProfileError' : 'fixedProfileEmpty')
    ctx.fillText(message, rect.x + rect.w / 2, rect.y + rect.h / 2); ctx.restore()
  }
  return drawing
}

export function registerWorkspaceDrawingExtensions() {
  for (const original of drawingTypes()) {
    if (extended.has(original.create)) continue
    const definition = { ...original, create(init: Parameters<typeof original.create>[0]) {
      let drawing = original.create(init)
      if (MIDLINE_TYPES.some(type => type === drawing.type)) drawing = extendMidline(drawing, init)
      if (drawing.type === 'box' || drawing.type === 'parallelchannel') drawing = extendShape(drawing, init)
      if (drawing.type === 'fixedrangevp') drawing = extendProfile(drawing,init)
      return extendDrawingVisibility(drawing, init)
    } }
    const hint = Object.getOwnPropertyDescriptor(original, 'placementHint')
    if (hint?.get) Object.defineProperty(definition, 'placementHint', hint)
    if (original.type === 'fixedrangevp') Object.defineProperty(definition, 'placementHint', { get: () => cw('fixedProfilePlace'), enumerable: true, configurable: true })
    extended.add(definition.create); registerDrawingType(definition)
  }
}
