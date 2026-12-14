import type { IndicatorHandle, InputValue, Vela } from '@luxalgo/vela'
import type { ChartCell } from '@luxalgo/vela/workspace'
import type { CellState } from '@luxalgo/vela/widget'
import { getNativeIndicator } from '@luxalgo/vela/plugin'
import { getLocalStorage } from '@/utils/storage'
import { COMPARISON_TYPE } from './comparisonSeries'
import { readPineMetadata } from './pineEngine'
import { rememberedPineLibraries, rememberPineLibraries, type PineLibrarySources } from './pineLibraryCatalog'
import { indicatorVisibilityRule, INDICATOR_VISIBILITY_KEY, workspaceIndicatorsHidden } from './indicatorVisibility'
import { cw } from './locale'
import { rememberChartIndicatorPreferences } from './indicatorPreferences'

export const INDICATOR_TEMPLATES_KEY = 'opentrading.chart.indicator-templates'
export type TemplateStudy = {
  name: string; nativeType?: string; source?: string; libraries?: PineLibrarySources
  inputs: Record<string, InputValue>; props: Record<string, InputValue>; hidden: boolean; pane: number
}
export type IndicatorTemplate = { id: string; name: string; version: number; studies: TemplateStudy[] }
const staged = new WeakMap<Vela, CellState>()
export const stableTemplateStudies = (chart: Vela) => staged.get(chart)
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))

function valid(template: IndicatorTemplate) {
  return template && typeof template.id === 'string' && typeof template.name === 'string' && template.name.trim()
    && Number.isInteger(template.version) && template.version > 0 && Array.isArray(template.studies)
    && template.studies.length > 0 && template.studies.every(item => item && typeof item.name === 'string'
      && (!!item.nativeType !== !!item.source) && typeof (item.nativeType ?? item.source) === 'string'
      && item.inputs && typeof item.inputs === 'object' && item.props && typeof item.props === 'object'
      && typeof item.hidden === 'boolean' && Number.isInteger(item.pane) && item.pane >= 0)
}
export function readIndicatorTemplates(): IndicatorTemplate[] {
  const raw = getLocalStorage()?.getItem(INDICATOR_TEMPLATES_KEY)
  if (!raw) return []
  const items = JSON.parse(raw)
  if (!Array.isArray(items) || !items.every(valid)) throw new Error(cw('invalidIndicatorTemplate'))
  return items
}
async function writeTemplate(change: (items: IndicatorTemplate[]) => IndicatorTemplate[]) {
  const write = () => {
    const storage = getLocalStorage()
    if (!storage) throw new Error(cw('browserStorageUnavailable'))
    storage.setItem(INDICATOR_TEMPLATES_KEY, JSON.stringify(change(readIndicatorTemplates())))
    window.dispatchEvent(new Event('opentrading:indicator-templates'))
  }
  if (navigator.locks) await navigator.locks.request(INDICATOR_TEMPLATES_KEY, write)
  else write()
}
export function captureTemplateStudies(cell: ChartCell): TemplateStudy[] {
  const groups = new Map<string, number>()
  const panes = cell.chart.panes.list(), price = panes.find(pane => pane.kind === 'price')
  if (price) groups.set(price.id, 0)
  let next = 1
  const inspection = cell.chart.inspect()
  for (const pane of panes) if (pane.kind !== 'price') groups.set(pane.id, next++)
  // Pane membership changes synchronously; renderer inspection follows on the next
  // frame. Capturing immediately after a move must preserve the actual grouping.
  const membership = new Map(panes.flatMap(pane => pane.indicators.map(indicator => [indicator.id, pane.id] as const)))
  return cell.chart.indicators().filter(handle => handle.nativeType !== COMPARISON_TYPE).map(handle => ({
    name: inspection.indicators.find(item => item.id === handle.id)?.title ?? handle.title, nativeType: handle.nativeType, source: handle.source,
    libraries: handle.source ? rememberedPineLibraries(handle.id, handle.source) : undefined,
    inputs: copy(handle.inputValues()), props: copy(handle.propValues()),
    hidden: !indicatorVisibilityRule(handle.inputValues()[INDICATOR_VISIBILITY_KEY], handle.visible).visible,
    pane: groups.get(membership.get(handle.id) ?? inspection.indicators.find(item => item.id === handle.id)?.paneId ?? price?.id ?? '') ?? 0,
  }))
}
export async function saveIndicatorTemplate(name: string, cell: ChartCell) {
  const studies = captureTemplateStudies(cell)
  if (!studies.length || !name.trim()) throw new Error(cw('emptyIndicatorTemplate'))
  await writeTemplate(items => {
    const existing = items.find(item => item.name === name.trim())
    const template = { id: existing?.id ?? crypto.randomUUID(), name: name.trim(), version: (existing?.version ?? 0) + 1, studies }
    return [...items.filter(item => item.id !== template.id), template]
  })
}
export async function removeIndicatorTemplate(id: string) { await writeTemplate(items => items.filter(item => item.id !== id)) }

export function readiness(handle: IndicatorHandle, chart: Vela, signal: AbortSignal) {
  if (chart.inspect().indicators.some(item => item.id === handle.id) || workspaceIndicatorsHidden(chart)) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    let ready = () => {}, failed = () => {}
    const finish = (error?: Error) => { clearTimeout(timer); ready(); failed(); signal.removeEventListener('abort', cancel); error ? reject(error) : resolve() }
    const cancel = () => finish(new Error(cw('indicatorTemplateCancelled')))
    const timer = setTimeout(() => finish(new Error(cw('scriptTimeout'))), 65000)
    ready = handle.on('ready', () => finish()); failed = handle.on('error', ({ error }) => finish(error))
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
}

/** New studies must compute successfully before replacing the existing set.
 * Autosave keeps the original ledger while staging, including during reloads. */
export async function applyIndicatorTemplate(cell: ChartCell, template: IndicatorTemplate, options: {
  signal?: AbortSignal; changed: () => void; failed: (cause: unknown) => void; record?: boolean
}) {
  if (!valid(template) && !(options.record === false && Array.isArray(template.studies) && !template.studies.length)) throw new Error(cw('invalidIndicatorTemplate'))
  const chart = cell.chart
  if (staged.has(chart)) throw new Error(cw('indicatorTemplateBusy'))
  const previous = captureTemplateStudies(cell), original = copy(cell.dehydrate())
  const old = chart.indicators().filter(handle => handle.nativeType !== COMPARISON_TYPE)
  const created: IndicatorHandle[] = [], planned: { handle: IndicatorHandle; study: TemplateStudy }[] = []
  const controller = new AbortController(), stop = () => controller.abort(), signal = controller.signal
  let committed = false
  options.signal?.addEventListener('abort', stop, { once: true })
  const offMarket = chart.on('load:start', stop)
  try {
    staged.set(chart, original)
    const supported = await chart.availableNativeIndicators(), singles = new Set<string>()
    // Resolve sources before touching the current chart. No remote library is
    // silently replaced by whatever version happens to be installed today.
    for (const study of template.studies) {
      if (signal.aborted || options.signal?.aborted) throw new Error(cw('indicatorTemplateCancelled'))
      if (study.nativeType) {
        const descriptor = getNativeIndicator(study.nativeType)
        if (!descriptor || !supported.some(item => item.type === study.nativeType && item.supported)) throw new Error(cw('unsupportedTemplateStudy', { name: study.name }))
        if (!descriptor.multiInstance) {
          if (singles.has(study.nativeType)) throw new Error(cw('invalidIndicatorTemplate'))
          singles.add(study.nativeType)
        }
      } else {
        const task = readPineMetadata(study.source!, study.libraries ?? {})
        signal.addEventListener('abort', task.cancel, { once: true })
        try { await Promise.race([task.result, new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error(cw('indicatorTemplateCancelled'))), { once: true }))]) }
        finally { signal.removeEventListener('abort', task.cancel); task.cancel() }
      }
    }
    for (const study of template.studies) {
      if (signal.aborted) throw new Error(cw('indicatorTemplateCancelled'))
      const existing = study.nativeType && !getNativeIndicator(study.nativeType)?.multiInstance ? old.find(handle => handle.nativeType === study.nativeType) : undefined
      if (existing) { planned.push({ handle: existing, study }); continue }
      const inputs = { ...study.inputs }; delete inputs[INDICATOR_VISIBILITY_KEY]
      let handle!: IndicatorHandle
      cell.history.silently(() => {
        if (study.nativeType) handle = chart.addNativeIndicator(study.nativeType, { inputs })
        else {
          const id = crypto.randomUUID(); rememberPineLibraries(id, study.source!, study.libraries ?? {})
          handle = chart.addIndicator(study.source!, { id, language: 'pine', inputs, props: study.props })
        }
      })
      created.push(handle); planned.push({ handle, study })
      await readiness(handle, chart, signal)
    }
    if (signal.aborted) throw new Error(cw('indicatorTemplateCancelled'))
    const panes = new Map<number, string>()
    cell.history.silently(() => {
      for (const { handle, study } of planned) {
        handle.setInputs(copy(study.inputs)); handle.setProps(copy(study.props))
        if (study.pane === 0) handle.moveTo('price')
        else if (panes.has(study.pane)) handle.moveTo({ pane: panes.get(study.pane)! })
        else {
          handle.moveTo({ newPane: {} })
          const pane = chart.panes.list().find(item => item.indicators.some(indicator => indicator.id === handle.id))
          if (pane) panes.set(study.pane, pane.id)
        }
        handle.setVisible(!study.hidden)
      }
      for (const handle of old) if (!planned.some(item => item.handle === handle)) handle.remove()
    })
    if (options.record !== false) {
      const restore = (studies: TemplateStudy[]) => { void applyIndicatorTemplate(cell, { ...template, studies }, { ...options, signal: undefined, record: false }).catch(options.failed) }
      cell.history.push({ undo: () => restore(previous), redo: () => restore(template.studies) })
    }
    committed = true
  } catch (cause) {
    cell.history.silently(() => {
      for (const handle of created) handle.remove()
      for (const handle of old) {
        const saved = previous[old.indexOf(handle)]
        if (saved) { handle.setInputs(saved.inputs); handle.setProps(saved.props); handle.setVisible(!saved.hidden) }
      }
    })
    throw cause
  } finally {
    staged.delete(chart); offMarket(); options.signal?.removeEventListener('abort', stop)
    if (committed) rememberChartIndicatorPreferences(chart)
    options.changed()
  }
}
