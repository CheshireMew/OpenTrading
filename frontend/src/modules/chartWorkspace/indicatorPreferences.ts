import type { IndicatorHandle, InputValue, Vela } from '@luxalgo/vela'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { getLocalStorage } from '@/utils/storage'
import { cw } from './locale'

export const INDICATOR_PREFERENCES_PREFIX = 'opentrading:preferences:indicator:'
type Values = Record<string, InputValue>
type Settings = { inputs: Values; props: Values }
type Preference = { version: 1; instances: Settings[] }
type Edit = { family: string; initial: Settings }
type Owner = { chart: Vela; primary: () => Vela; dirty: () => void; onError: (error: unknown) => void; skip: () => boolean; seedFromLayout: boolean; edits: Map<string, Edit>; applying: boolean; queued: boolean }
const owners = new WeakMap<Vela, Owner>()
const scripts = new WeakMap<Vela, Map<string, string>>()
const sourceFamilies = new WeakMap<IndicatorHandle, { source: string; key: string }>()
const changes = 'opentrading:indicator-preferences'
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
const values = (value: unknown): value is Values => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.values(value).every(item => ['string', 'boolean', 'number'].includes(typeof item))
const settings = (handle: IndicatorHandle): Settings => ({
  // Showing a study and restricting it to certain chart periods remain local.
  inputs: Object.fromEntries(Object.entries(handle.inputValues()).filter(([key]) => key !== '__opentrading_visibility')),
  props: handle.propValues(),
})
function family(chart: Vela, handle: IndicatorHandle) {
  if (handle.nativeType) return handle.nativeType.startsWith('opentrading-') ? undefined : 'native:' + handle.nativeType
  const id = scripts.get(chart)?.get(handle.id)
  if (id) return 'pine:' + id
  if (!handle.source) return
  const previous = sourceFamilies.get(handle)
  if (previous?.source === handle.source) return previous.key
  // Source-only studies (templates and the public chart API) have no document
  // ID. Keep identical source together without combining unrelated same-title code.
  let first = 2166136261, second = 5381
  for (let index = 0; index < handle.source.length; index++) {
    const char = handle.source.charCodeAt(index)
    first = Math.imul(first ^ char, 16777619); second = Math.imul(second, 33) ^ char
  }
  const key = `pine-source:${(first >>> 0).toString(16)}:${(second >>> 0).toString(16)}:${handle.source.length}`
  sourceFamilies.set(handle, { source: handle.source, key })
  return key
}
function read(family: string): Preference | undefined {
  const raw = getLocalStorage()?.getItem(INDICATOR_PREFERENCES_PREFIX + family)
  if (!raw) return
  try {
    const result = JSON.parse(raw)
    if (result?.version === 1 && Array.isArray(result.instances) && result.instances.length
      && result.instances.every((item: Settings) => item && values(item.inputs) && values(item.props))) return result
  } catch { /* Ignore a malformed imported preference; retain the chart's inputs. */ }
}
export function preferredPineSettings(scriptId: string, index = 0): Settings | undefined {
  const preference = read('pine:' + scriptId)
  return preference ? copy(preference.instances[index] ?? preference.instances[0]!) : undefined
}
export function nativeShortcutSettings(chart: Vela, type: string) {
  const owner = owners.get(chart)
  const count = owner && !owner.skip() ? read('native:' + type)?.instances.length ?? 0 : 0
  // addNativeIndicator applies shared settings. Restore only local visibility
  // when available, otherwise let the workspace migrate its legacy inputs.
  function restore(handle: IndicatorHandle, local: Values) {
    if (!count && (!owner || owner.seedFromLayout)) return handle.setInputs(local)
    const applying = owner?.applying ?? false
    if (owner) owner.applying = true
    try {
      if (!count) handle.setInputs(local)
      else if (local.__opentrading_visibility !== undefined) handle.setInput('__opentrading_visibility', local.__opentrading_visibility)
    } finally { if (owner) owner.applying = applying }
  }
  return { count, restore }
}
function members(chart: Vela, key: string) { return chart.indicators().filter(handle => family(chart, handle) === key) }
function write(key: string, instances: Settings[]) {
  const storage = getLocalStorage()
  if (!storage) throw new Error(cw('browserStorageUnavailable'))
  const next: Preference = { version: 1, instances }
  if (same(read(key), next)) return
  storage.setItem(INDICATOR_PREFERENCES_PREFIX + key, JSON.stringify(next))
  window.dispatchEvent(new CustomEvent(changes, { detail: key }))
  window.dispatchEvent(new Event('opentrading:personal-data-changed'))
}
function seed(owner: Owner) {
  // Only a workspace layout may supply legacy defaults. Opening an old symbol
  // preview first must not promote its factory settings to personal settings.
  if (!owner.seedFromLayout || owner.skip()) return
  for (const key of new Set(owner.chart.indicators().map(handle => family(owner.chart, handle)))) {
    if (!key || read(key) || [...owner.edits.values()].some(edit => edit.family === key)) continue
    // When migrating old layouts, prefer the chart the user was actually using,
    // rather than letting an earlier background cell's factory settings win.
    const active = owners.get(owner.primary()), preferred = active && !active.skip() && ![...active.edits.values()].some(edit => edit.family === key) ? members(active.chart, key) : []
    write(key, (preferred.length ? preferred : members(owner.chart, key)).map(settings))
  }
}
function reconcile(owner: Owner) {
  if (owner.applying || owner.skip()) return
  owner.applying = true
  try {
    const indices = new Map<string, number>()
    for (const handle of owner.chart.indicators()) {
      const key = family(owner.chart, handle)
      if (!key) continue
      const index = indices.get(key) ?? 0
      indices.set(key, index + 1)
      if ([...owner.edits.values()].some(edit => edit.family === key)) continue
      const preference = read(key), preferred = preference?.instances[index] ?? preference?.instances[0]
      if (!preferred) continue
      const current = settings(handle)
      if (!same(current.inputs, { ...current.inputs, ...preferred.inputs })) handle.setInputs(copy(preferred.inputs))
      if (!same(current.props, { ...current.props, ...preferred.props })) handle.setProps(copy(preferred.props))
    }
  } finally { owner.applying = false }
}
function refresh(owner: Owner) {
  try { reconcile(owner); seed(owner) } catch (error) { owner.onError(error) }
}
function queue(owner: Owner) {
  if (owner.queued) return
  owner.queued = true
  queueMicrotask(() => { owner.queued = false; if (owners.get(owner.chart) === owner) refresh(owner) })
}
function remember(owner: Owner, handle: IndicatorHandle) {
  const key = family(owner.chart, handle)
  if (!key) return
  const handles = members(owner.chart, key), previous = read(key)
  const instances = handles.map((item, index) => copy(previous?.instances[index] ?? settings(item)))
  const index = handles.indexOf(handle)
  if (index >= 0) { instances[index] = settings(handle); write(key, instances) }
}
export function beginIndicatorPreferencesEdit(chart: Vela, handle: IndicatorHandle) {
  const owner = owners.get(chart), key = family(chart, handle)
  if (!owner || !key) return
  // A reset rebuilds the dialog; its original Cancel snapshot still applies.
  if (!owner.edits.has(handle.id)) owner.edits.set(handle.id, { family: key, initial: copy(settings(handle)) })
  return (outcome: 'accept' | 'cancel' | 'rebuild') => {
    if (outcome === 'rebuild') return
    const edit = owner.edits.get(handle.id)
    owner.edits.delete(handle.id)
    try {
      if (outcome === 'accept' && edit && chart.indicators().includes(handle) && !same(edit.initial, settings(handle))) remember(owner, handle)
      reconcile(owner)
      owner.dirty()
    } catch (error) { owner.onError(error) }
  }
}
export function bindIndicatorPreferences(chart: Vela, id: string, scriptId?: string) {
  if (!scriptId) return
  let bindings = scripts.get(chart)
  if (!bindings) { bindings = new Map(); scripts.set(chart, bindings) }
  bindings.set(id, scriptId)
  const owner = owners.get(chart)
  if (owner) refresh(owner)
}
export function rememberChartIndicatorPreferences(chart: Vela) {
  const owner = owners.get(chart)
  if (!owner) return
  try {
    for (const key of new Set(chart.indicators().map(handle => family(chart, handle))))
      if (key) write(key, members(chart, key).map(settings))
  } catch (error) { owner.onError(error) }
}
export function installIndicatorPreferences(workspace: VelaWorkspace, deps: {
  dirty: () => void; onError: (error: unknown) => void; skip: (chart: Vela) => boolean
  seedFromLayout?: boolean
}) {
  const attached = new Map<Vela, { owner: Owner; off: () => void }>()
  let restoring = 0
  function attach() {
    const cells = workspace.cells()
    for (const [chart, entry] of attached) if (!cells.some(cell => cell.chart === chart)) {
      entry.off(); owners.delete(chart); attached.delete(chart)
    }
    for (const { chart } of cells) if (!attached.has(chart)) {
      const owner: Owner = { chart, primary: () => workspace.active.chart, dirty: deps.dirty, onError: deps.onError,
        skip: () => restoring > 0 || deps.skip(chart), seedFromLayout: deps.seedFromLayout ?? true,
        edits: new Map(), applying: false, queued: false }
      owners.set(chart, owner)
      const addNative = chart.addNativeIndicator
      const add: typeof addNative = (type, options) => {
        if (owner.skip()) return addNative.call(chart, type, options)
        const key = 'native:' + type, preference = read(key)
        const preferred = preference?.instances[members(chart, key).length] ?? preference?.instances[0]
        const before = new Set(chart.indicators())
        const handle = addNative.call(chart, type, { ...options, inputs: { ...preferred?.inputs, ...options?.inputs } })
        if (!before.has(handle) && options?.inputs) {
          try { remember(owner, handle) } catch (error) { owner.onError(error) }
        }
        refresh(owner)
        return handle
      }
      chart.addNativeIndicator = add
      const offs = [chart.on('indicator:added', () => queue(owner)), chart.on('indicator:inputs', ({ id }) => {
        if (owner.applying || owner.skip()) return
        const handle = chart.indicators().find(item => item.id === id), key = handle && family(chart, handle)
        if (!handle || !key || [...owner.edits.values()].some(edit => edit.family === key)) return
        try { remember(owner, handle) } catch (error) { owner.onError(error) }
      })]
      attached.set(chart, { owner, off: () => { offs.forEach(off => off()); if (chart.addNativeIndicator === add) chart.addNativeIndicator = addNative } })
      queue(owner)
    }
  }
  function refreshAll() { attach(); for (const { owner } of attached.values()) queue(owner) }
  function flush() {
    for (const { owner } of attached.values()) for (const [id, edit] of owner.edits) {
      const handle = owner.chart.indicators().find(item => item.id === id)
      if (handle && !same(edit.initial, settings(handle))) {
        try { remember(owner, handle) } catch (error) { owner.onError(error) }
      }
    }
  }
  const storage = (event: StorageEvent) => { if (event.key === null || event.key.startsWith(INDICATOR_PREFERENCES_PREFIX)) refreshAll() }
  const offs = [workspace.on('cell:created', attach), workspace.on('cell:destroyed', attach),
    workspace.on('layout:changed', refreshAll), workspace.on('state:changed', refreshAll)]
  // Restoring an old document is not a new preference edit, including through
  // the public workspace API and cells reconstructed from the hidden-cell pool.
  const applyState = workspace.applyState, setLayout = workspace.setLayout
  const apply: typeof applyState = (...args) => {
    restoring++
    try { return applyState.apply(workspace, args) } finally { restoring--; refreshAll() }
  }
  const layout: typeof setLayout = (...args) => {
    restoring++
    try { return setLayout.apply(workspace, args) } finally { restoring--; refreshAll() }
  }
  workspace.applyState = apply; workspace.setLayout = layout
  window.addEventListener(changes, refreshAll)
  window.addEventListener('storage', storage)
  window.addEventListener('opentrading:personal-sync', refreshAll)
  window.addEventListener('pagehide', flush)
  attach()
  return {
    refresh: refreshAll,
    dispose() {
      offs.forEach(off => off())
      window.removeEventListener(changes, refreshAll); window.removeEventListener('storage', storage)
      window.removeEventListener('opentrading:personal-sync', refreshAll); window.removeEventListener('pagehide', flush)
      for (const [chart, entry] of attached) { entry.off(); owners.delete(chart) }
      attached.clear()
      if (workspace.applyState === apply) workspace.applyState = applyState
      if (workspace.setLayout === layout) workspace.setLayout = setLayout
    },
  }
}
