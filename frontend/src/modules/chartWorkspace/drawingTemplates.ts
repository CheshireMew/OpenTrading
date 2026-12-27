import type { DrawingStyle, DrawingText, SerializedDrawing } from '@luxalgo/vela'
import { getLocalStorage } from '@/utils/storage'

export type DrawingTemplate = {
  id: string
  type: string
  name: string
  style: DrawingStyle
  text?: Omit<DrawingText, 'value'>
  props?: SerializedDrawing['props']
}
const STORAGE_KEY = 'opentrading.chart.drawing-templates'
function templateProps(drawing: Pick<SerializedDrawing,'props'>) {
  const props={...drawing.props};delete props.__opentradingSync;delete props.__opentradingRevision
  return props
}

function templates(): DrawingTemplate[] {
  try {
    const saved = JSON.parse(getLocalStorage()?.getItem(STORAGE_KEY) ?? 'null')
    return saved?.version === 1 && Array.isArray(saved.items) ? saved.items.filter((item: Partial<DrawingTemplate>) =>
      item && typeof item.id === 'string' && typeof item.type === 'string' && typeof item.name === 'string' && item.style &&
      typeof item.style.lineColor === 'string' && Number.isFinite(item.style.lineWidth) &&
      ['solid', 'dashed', 'dotted'].includes(item.style.lineStyle)) : []
  } catch { return [] }
}
function write(items: DrawingTemplate[]) {
  const storage = getLocalStorage()
  if (!storage) throw new Error('Template storage is unavailable')
  storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, items }))
}
export const drawingTemplates = (type: string) => templates().filter(item => item.type === type)

export class DuplicateDrawingTemplate extends Error {}

export function saveDrawingTemplate(name: string, drawing: SerializedDrawing) {
  name = name.trim()
  if (!name) throw new Error('A template name is required')
  const items = templates()
  if (items.some(item => item.type === drawing.type && item.name === name)) throw new DuplicateDrawingTemplate()
  const text = drawing.text ? { ...drawing.text } : undefined
  if (text) delete (text as Partial<DrawingText>).value
  const item: DrawingTemplate = { id: crypto.randomUUID(), type: drawing.type, name,
    style: structuredClone(drawing.style), text, props: structuredClone(templateProps(drawing)) }
  write([...items, item])
  return item
}
export function removeDrawingTemplate(id: string) { write(templates().filter(item => item.id !== id)) }

export function applyDrawingTemplate(template: DrawingTemplate, drawing: SerializedDrawing): SerializedDrawing {
  const identity=Object.fromEntries(Object.entries(drawing.props??{}).filter(([key])=>['__opentradingSync','__opentradingRevision'].includes(key)))
  return { ...drawing, style: structuredClone(template.style), props: {...structuredClone(templateProps(template)),...identity},
    text: template.text ? { ...structuredClone(template.text), value: drawing.text?.value ?? '' } : drawing.text }
}
