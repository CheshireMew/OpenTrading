import { drawingTypes, registerDrawingType, type DrawingStyle } from '@luxalgo/vela'
import { getLocalStorage } from '@/utils/storage'
import { registerWorkspaceDrawingExtensions } from './drawingExtensions'

const LINE_GROUPS = new Set(['lines', 'channels', 'pitchforks'])
const SHAPES = new Set(['arrow', 'box', 'ellipse', 'triangle', 'polyline', 'freehand', 'circle', 'rotatedrect', 'path', 'arc', 'curve'])
const DRAWING_GRAY = '#787878'
const RECTANGLE_COLORS = 'opentrading.chart.rectangle-colors'
let measurementRegistered = false

// Keep the original gray defaults for Reset. Only new rectangles and their
// placement previews use these colors, including the picker's alpha channel.
const rectangleColors = {
  read() {
    try {
      const saved = JSON.parse(getLocalStorage()?.getItem(RECTANGLE_COLORS) ?? 'null')
      if (typeof saved?.lineColor === 'string' && typeof saved.fillColor === 'string' &&
          CSS.supports('color', saved.lineColor) && CSS.supports('color', saved.fillColor)) {
        return { lineColor: saved.lineColor, fillColor: saved.fillColor }
      }
    } catch { /* Vela still keeps the current chart's last style in memory. */ }
  },
  save({ lineColor, fillColor = 'transparent' }: DrawingStyle, previous?: DrawingStyle) {
    if (previous?.lineColor === lineColor && previous.fillColor === fillColor) return
    try {
      const storage = getLocalStorage()
      const value = JSON.stringify({ lineColor, fillColor })
      if (storage && storage.getItem(RECTANGLE_COLORS) !== value) storage.setItem(RECTANGLE_COLORS, value)
    } catch { /* Storage can be read-only. */ }
  },
}

export function registerWorkspaceDrawingDefaults() {
  for (const definition of drawingTypes()) {
    if (definition.type === 'datepricerange') {
      if (measurementRegistered) continue
      registerDrawingType({
        ...definition,
        defaultStyle: { ...definition.defaultStyle, lineColor: DRAWING_GRAY, fillColor: `${DRAWING_GRAY}14` },
        create(init) {
          const drawing = definition.create(init)
          const schema = drawing.schema()
          drawing.schema = () => ({ ...schema, fields: [
            { path: 'style.lineColor', label: 'Border color', kind: 'color', group: 'line' },
            ...schema.fields.filter(field => ['style.lineWidth', 'style.lineStyle'].includes(field.path)),
            { path: 'style.fillColor', label: 'Fill color', kind: 'color', group: 'fill' },
          ] })
          return drawing
        },
      })
      measurementRegistered = true
      continue
    }
    const line = LINE_GROUPS.has(definition.group) || definition.type === 'arrow'
    if (!line && !SHAPES.has(definition.type)) continue
    const defaultStyle: DrawingStyle = {
      ...definition.defaultStyle,
      lineColor: DRAWING_GRAY,
      lineWidth: 1,
      lineStyle: line ? 'dashed' : 'solid',
      ...(definition.defaultStyle.fillColor ? { fillColor: `${DRAWING_GRAY}14` } : {}),
    }
    // Seed the factory, including placement previews and "Reset settings".
    // The SDK still merges the user's last-used style and explicit overrides
    // over this seed, and deserializes existing drawings with their own styles.
    registerDrawingType({ ...definition, defaultStyle, ...(definition.type === 'box' ? { workspaceColors: rectangleColors } : {}) })
  }
  registerWorkspaceDrawingExtensions()
}
