import type { Drawing, SerializedDrawing, Vela } from '@luxalgo/vela'

export const drawingIntervalGroups = [
  { key: 'seconds', label: 'Seconds', max: 299 },
  { key: 'minutes', label: 'Minutes', max: 1440 },
  { key: 'hours', label: 'Hours', max: 24 },
  { key: 'days', label: 'Days', max: 366 },
  { key: 'weeks', label: 'Weeks', max: 52 },
  { key: 'months', label: 'Months', max: 12 },
] as const
type Interval = typeof drawingIntervalGroups[number]['key']
type IntervalRange = { enabled: boolean; from: number; to: number }
export type DrawingVisibility = Record<Interval, IntervalRange> & { ticks: boolean; ranges: boolean; version:3 }
export type ScopedDrawing = Drawing & { visibility: DrawingVisibility; workspaceVisibleOn: (timeframe: string) => boolean }

export function drawingVisibility(value?: unknown): DrawingVisibility {
  const saved = value && typeof value === 'object' ? value as Omit<Partial<DrawingVisibility>,'version'>&{version?:number} : {}
  const legacyDefault=saved.version!==3&&saved.ticks!==false&&saved.ranges!==false&&drawingIntervalGroups.every(({key,max})=>{
    const range=saved[key]
    const oldMax=key==='seconds'||key==='minutes'&&saved.version!==2?59:max
    return range?.enabled!==false&&(range?.from??1)===1&&(range?.to??oldMax)===oldMax
  })
  const ranges = Object.fromEntries(drawingIntervalGroups.map(({ key, max }) => {
    const range = saved[key]
    const clamp = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value)
      ? Math.max(1, Math.min(max, Math.round(value))) : fallback
    const a = clamp(range?.from, 1), b = clamp(legacyDefault?max:range?.to, max)
    return [key, { enabled: range?.enabled !== false, from: Math.min(a, b), to: Math.max(a, b) }]
  }))
  return { ...ranges, ticks: saved.ticks !== false, ranges: saved.ranges !== false,version:3 } as DrawingVisibility
}

export function drawingVisibleOn(value: unknown, timeframe: string): boolean {
  const rule = drawingVisibility(value)
  if (/^\d*T$/.test(timeframe)) return rule.ticks
  if (/^\d*R$/.test(timeframe)) return rule.ranges
  const period = /^(\d+)?([SDWM])$/.exec(timeframe)
  let key: Interval, count: number
  if (period) {
    key = ({ S: 'seconds', D: 'days', W: 'weeks', M: 'months' } as const)[period[2] as 'S' | 'D' | 'W' | 'M']
    count = Number(period[1] ?? 1)
  } else if (/^\d+$/.test(timeframe)) {
    const minutes = Number(timeframe)
    key = minutes >= 60 && minutes % 60 === 0 ? 'hours' : 'minutes'
    count = key === 'hours' ? minutes / 60 : minutes
  } else return true
  const range = rule[key]
  return range.enabled && count >= range.from && count <= range.to
}

export function extendDrawingVisibility(drawing: Drawing, init: Partial<SerializedDrawing>) {
  const item = drawing as ScopedDrawing
  item.visibility = drawingVisibility(init.props?.visibility)
  item.workspaceVisibleOn = timeframe => drawingVisibleOn(item.visibility, timeframe)
  const serialize = drawing.serialize.bind(drawing), applyProps = drawing.applyProps.bind(drawing)
  drawing.serialize = () => {
    const doc = serialize()
    return { ...doc, props: { ...doc.props, visibility: drawingVisibility(item.visibility) } }
  }
  drawing.applyProps = props => { applyProps(props); item.visibility = drawingVisibility(props.visibility) }
  return drawing
}

export function installDrawingVisibility(chart: Vela) {
  const bridge = chart.renderer.get('opentrading.drawingDisplay') as { apply?: (state: { timeframe: string }) => void } | undefined
  if (!bridge?.apply) return () => {}
  const update = ({ timeframe }: { timeframe: string }) => bridge.apply!({ timeframe })
  update({ timeframe: chart.market.timeframe ?? '60' })
  const off = [chart.on('load:start', update), chart.on('market:changed', update)]
  return () => off.forEach(dispose => dispose())
}
