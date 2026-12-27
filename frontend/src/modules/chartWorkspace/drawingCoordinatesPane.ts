import { deserializeDrawing, type DrawingPoint, type OHLCV } from '@luxalgo/vela'
import { buildFieldControl } from '@luxalgo/vela/ui'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { WorkspaceRenderer } from './chartPresentation'
import { isPriceChart, type PriceTimeline } from './priceChartTypes'
import { element, type DrawingControls } from './drawingSettingsControls'

type Cell = ReturnType<VelaWorkspace['cells']>[number]

// Freeze the bar indices for the duration of an edit, including while quotes arrive.
export function createCoordinatesPane(owner: Cell, controls: DrawingControls) {
  const { live, drawing, actions, row } = controls
  const bars: readonly OHLCV[] = [...(WorkspaceRenderer.forHost(owner.host)?.drawingBars ?? [])]
  const timeline=isPriceChart(owner.chart.renderer.get('priceStyle'))?owner.chart.renderer.get('opentrading.priceTimeline') as PriceTimeline|undefined:undefined
  const barStep = bars.length > 1 ? Math.max(1,bars[bars.length - 1]!.time - bars[bars.length - 2]!.time) : 60_000
  const barIndex = (point: DrawingPoint) => {
    if (!bars.length) return 0
    if(timeline)return Math.round(timeline.pointLogical(point))-bars.length+1
    const time=point.time
    let lo = 0, hi = bars.length
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (bars[mid]!.time < time) lo = mid + 1; else hi = mid }
    if (lo === bars.length) return Math.round((time - bars[bars.length - 1]!.time) / barStep)
    if (lo === 0) return Math.round((time - bars[0]!.time) / barStep) - bars.length + 1
    return (Math.abs(bars[lo]!.time - time) < Math.abs(bars[lo - 1]!.time - time) ? lo : lo - 1) - bars.length + 1
  }
  const timeAtBar = (index: number) => {
    const absolute = index + bars.length - 1
    return bars[absolute]?.time ?? (absolute < 0 ? bars[0]!.time + absolute * barStep : bars[bars.length - 1]!.time + index * barStep)
  }
  return () => {
    const slots = live().anchorSchema().slots
    live().anchors.forEach((anchor, index) => {
      if (drawing.type === 'parallelchannel' && index > 1) return
      const update = (next: Partial<DrawingPoint>) => {
        const copy = deserializeDrawing(live().serialize())
        if (!copy) return
        const offset = copy.type === 'parallelchannel' && copy.anchors[2]
          ? copy.anchors[2].price - (copy.anchors[0]!.price + copy.anchors[1]!.price) / 2 : null
        copy.anchors[index] = { ...copy.anchors[index]!, ...next }; copy.constrainHandleDrag(index)
        if (offset !== null) copy.anchors[2] = { time: (copy.anchors[0]!.time + copy.anchors[1]!.time) / 2,barBlend:[{...copy.anchors[0]!},{...copy.anchors[1]!},.5],
          price: (copy.anchors[0]!.price + copy.anchors[1]!.price) / 2 + offset }
        actions.patch({ anchors: copy.anchors })
      }
      const values = element('div', 'cw-drawing-coordinate-values')
      if (slots[index]?.free !== 'x') {
        const price = buildFieldControl({ kind: 'number', title: 'Price', value: anchor.price, commit: 'blur', fill: false, onChange: price => update({ price }) }).el
        price.dataset.drawingCoordinate = `${index}.price`; values.append(price)
      }
      if (bars.length && slots[index]?.free !== 'y') {
        const bar = buildFieldControl({ kind: 'number', title: 'Bar', value: barIndex(anchor), integer: true, commit: 'blur', fill: false,
          onChange: index => update(timeline?timeline.pointAt(index+bars.length-1,anchor.price):{ time: timeAtBar(index) }) }).el
        bar.dataset.drawingCoordinate = `${index}.bar`; values.append(bar)
      }
      const caption = slots[index]?.free === 'x' ? '(bar)' : slots[index]?.free === 'y' ? '(price)' : '(price, bar)'
      row(`#${index + 1}`, values).firstElementChild!.append(element('span', '', caption))
    })
    if (drawing.type === 'parallelchannel' && live().anchors.length >= 3) {
      const [a, b, c] = live().anchors
      const offset = buildFieldControl({ kind: 'number', value: c!.price - (a!.price + b!.price) / 2, commit: 'blur', fill: false,
        onChange: offset => {
          const anchors = live().anchors.map(anchor => ({ ...anchor }))
          anchors[2]!.price = (anchors[0]!.price + anchors[1]!.price) / 2 + offset
          actions.patch({ anchors })
        } }).el
      offset.dataset.drawingCoordinate = 'offset'
      row('Price offset', offset)
    }
  }
}
