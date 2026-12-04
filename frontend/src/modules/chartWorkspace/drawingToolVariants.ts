import { getDrawingType, registerDrawingType, type Drawing, type DrawingPoint, type DrawingTypeKey } from '@luxalgo/vela'
import { h, render, type Component } from 'vue'
import IconArrowsHorizontal from '@tabler/icons-vue/icons/IconArrowsHorizontal'
import IconArrowsVertical from '@tabler/icons-vue/icons/IconArrowsVertical'
import IconArrowUpRight from '@tabler/icons-vue/icons/IconArrowUpRight'
import IconArrowDownRight from '@tabler/icons-vue/icons/IconArrowDownRight'
import { cw } from './locale'

// The runtime registry accepts additional string keys; Vela 0.7's declaration
// lists only its bundled keys. Keep the cast at this registration boundary.
export const PRICE_RANGE = 'pricerange' as DrawingTypeKey
export const DATE_RANGE = 'daterange' as DrawingTypeKey
export const LONG_POSITION = 'longposition' as DrawingTypeKey
export const SHORT_POSITION = 'shortposition' as DrawingTypeKey
type MeasureBox = Drawing & { showPrice: boolean; showDate: boolean }
type PositionTool = Drawing & { direction: 'long' | 'short'; resolved: () => [DrawingPoint, DrawingPoint, DrawingPoint] | null }

function icon(component: Component) {
  const host = document.createElement('div')
  render(h(component, { size: 24, stroke: 1.25, style: { strokeWidth: 1.25 }, 'aria-hidden': 'true', 'data-cw-drawing-icon': '' }), host)
  const markup = host.innerHTML
  render(null, host)
  return markup
}

export function registerDrawingToolVariants() {
  const range = getDrawingType('datepricerange'), position = getDrawingType('position')
  if (range) for (const [type, label, glyph, price] of [
    [PRICE_RANGE, 'Price Range', IconArrowsVertical, true],
    [DATE_RANGE, 'Date Range', IconArrowsHorizontal, false],
  ] as const) {
    if (getDrawingType(type)) continue
    registerDrawingType({ ...range, type, label, icon: icon(glyph), get placementHint() { return cw('rangePlace') }, create(init) {
      const drawing = Object.assign(range.create(init), { type }) as MeasureBox
      drawing.showPrice = price; drawing.showDate = !price
      const applyProps = drawing.applyProps.bind(drawing)
      drawing.applyProps = props => { applyProps(props); drawing.showPrice = price; drawing.showDate = !price }
      drawing.schema = () => ({ fields: [
        { path: 'style.lineColor', label: 'Border color', kind: 'color', group: 'line' },
        { path: 'style.lineWidth', label: 'Line width', kind: 'number', min: 1, max: 4, group: 'line' },
        { path: 'style.lineStyle', label: 'Line style', kind: 'lineStyle', group: 'line' },
        { path: 'style.fillColor', label: 'Fill color', kind: 'color', group: 'fill' },
        { path: 'text.color', label: 'Text color', kind: 'color', group: 'text' },
        { path: 'text.size', label: 'Text size', kind: 'select', group: 'text', options: [
          { value: 'small', label: 'Small' }, { value: 'normal', label: 'Normal' }, { value: 'large', label: 'Large' },
        ] },
      ] })
      return drawing
    } })
  }
  if (position) for (const [type, label, glyph, direction] of [
    [LONG_POSITION, 'Long Position', IconArrowUpRight, 'long'],
    [SHORT_POSITION, 'Short Position', IconArrowDownRight, 'short'],
  ] as const) {
    if (getDrawingType(type)) continue
    registerDrawingType({ ...position, type, label, icon: icon(glyph), create(init) {
      const drawing = Object.assign(position.create(init), { type }) as PositionTool
      const resolved = drawing.resolved.bind(drawing), placed = drawing.onPlaced.bind(drawing)
      drawing.resolved = () => {
        const points = resolved()
        if (!points || drawing.anchors.length !== 2 || (points[2].price >= points[0].price) === (direction === 'long')) return points
        return [points[0], { ...points[1], price: 2 * points[0].price - points[1].price }, { ...points[2], price: 2 * points[0].price - points[2].price }]
      }
      drawing.onPlaced = proj => { placed(proj); drawing.direction = direction }
      if (init.type === undefined && drawing.anchors.length >= 3) drawing.direction = direction
      return drawing
    } })
  }
}
