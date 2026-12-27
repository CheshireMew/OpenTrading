import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import type { ChartConfig } from '@luxalgo/vela'
import { chartApi, type PatternSearchJob, type PatternSearchRequest, type ChartSymbol, type ChartBar } from './api'
import type { WorkspaceReplay } from './workspaceReplay'
import { WorkspaceRenderer } from './chartPresentation'
import { fromVela, timeframes } from './marketIdentity'
import { periodEnd } from './replayModel'
import { cw } from './locale'
import { PATTERN_RANGE_LAYER, type PatternRangeSource } from './patternRangeLayer'
import { readPatternDefaults, writePatternDefaults } from './patternDefaults'
import {isTickTimeframe} from './intervals.mjs'

const CURRENT_BARS = 20

export function createWorkspacePatterns(deps: { workspace: Ref<VelaWorkspace | undefined>; activeCell: Ref<string>; symbols: Ref<ChartSymbol[]>; replay: WorkspaceReplay }) {
  const defaults = readPatternDefaults()
  const open = ref(false), picking = ref(false), bars = ref(defaults.bars), lookback = ref(defaults.lookback), horizon = ref(defaults.horizon), matchAmplitude = ref(defaults.matchAmplitude)
  const range = shallowRef<{ start: number; end: number }>(), job = shallowRef<PatternSearchJob>(), selected = ref(0), error = ref('')
  const submitting = ref(false), cancelling = ref(false), revision = ref(0)
  const snapshot = shallowRef<ChartBar[]>(), tick = shallowRef<{ cell: string; timeframe: string; bar: ChartBar }>()
  const searchFrom = ref(defaults.searchFrom), searchTo = ref(defaults.searchTo)
  let disposed = false, paused = false, generation = 0, poll: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | undefined
  const layers = new Map<string, { renderer: WorkspaceRenderer; source: PatternRangeSource; remove: () => void }>()
  const busy = computed(() => submitting.value || ['queued', 'running'].includes(job.value?.status ?? ''))
  // Layout restoration briefly has no cells; the SDK's active getter throws.
  const currentCell = () => deps.workspace.value?.cell(deps.activeCell.value)
  const symbol = computed(() => { revision.value; return deps.symbols.value.find(info => info.id === fromVela(currentCell()?.symbol ?? '')) })
  const available = computed(() => { const info=symbol.value; return !isTickTimeframe(timeframe.value)&&!!info && ['spot','usdm'].includes(info.market) && info.symbol.toUpperCase().replace(/[-/]/g,'')==='BTC'+info.currency.toUpperCase() })
  const timeframe = computed(() => { revision.value; return timeframes[currentCell()?.timeframe ?? ''] ?? currentCell()?.timeframe ?? '1h' })
  const timeZone = computed(() => { revision.value; const config = currentCell()?.chart.renderer.getConfig() as ChartConfig | undefined; return config?.timeScale.timezone ?? symbol.value?.timezone ?? 'Asia/Shanghai' })
  const result = computed(() => job.value?.result)
  const match = computed(() => result.value?.matches[selected.value])
  const stale = computed(() => result.value && (result.value.symbol.id !== symbol.value?.id || result.value.timeframe !== timeframe.value))
  const percent = computed(() => {
    const progress = job.value?.progress
    return progress?.total ? Math.min(99, Math.round((progress.completed ?? 0) / progress.total * 100)) : undefined
  })
  function cutoff() { return deps.replay.active.value ? deps.replay.now.value : Date.now() }
  const preview = computed(() => {
    revision.value; open.value
    const source = layers.get(currentCell()?.id ?? '')?.source
    const tf = timeframe.value, ceiling = cutoff(), bounds = range.value
    if(isTickTimeframe(tf))return []
    const rows = (source?.bars ?? []).filter(bar => periodEnd(bar.time, tf) <= ceiling &&
      (!bounds || (bar.time >= bounds.start && bar.time < bounds.end)))
    return (bounds ? rows : rows.slice(-bars.value)).map(bar => ({ ...bar, closeTime: periodEnd(bar.time, tf), closed: true }))
  })
  const query = computed(() => busy.value && snapshot.value ? snapshot.value : result.value?.query ?? snapshot.value ?? preview.value)
  const current = computed(() => {
    revision.value; open.value
    const id = currentCell()?.id ?? '', tf = timeframe.value, ceiling = cutoff()
    if(isTickTimeframe(tf))return []
    const source = layers.get(id)?.source
    const rows = (source?.bars ?? []).filter(bar => bar.time < ceiling).slice(-CURRENT_BARS)
      .map(bar => ({ ...bar, closeTime: periodEnd(bar.time, tf), closed: periodEnd(bar.time, tf) <= ceiling }))
    const update = tick.value
    if (update?.cell === id && update.timeframe === tf && update.bar.time < ceiling) {
      const index = rows.findIndex(bar => bar.time === update.bar.time)
      if (index >= 0) rows[index] = update.bar
      else if (!rows.length || update.bar.time > rows[rows.length - 1]!.time) rows.push(update.bar)
    }
    return rows.slice(-CURRENT_BARS)
  })
  function paint() {
    const cell = currentCell()
    const selected = query.value
    const selection = range.value ?? (selected.length ? { start: selected[0]!.time, end: selected[selected.length - 1]!.closeTime } : undefined)
    for (const [id, layer] of layers) {
      const bounds = open.value && id === cell?.id ? selection : undefined
      layer.source.start = bounds?.start; layer.source.end = bounds?.end
      layer.renderer.setNativeData(PATTERN_RANGE_LAYER, layer.source)
    }
  }
  function attach() {
    const workspace = deps.workspace.value
    for (const [id, layer] of layers) if (!workspace?.cells().some(cell => cell.id === id)) { layer.remove(); layers.delete(id) }
    for (const cell of workspace?.cells() ?? []) {
      const renderer = WorkspaceRenderer.forHost(cell.host)
      if (!renderer || layers.has(cell.id)) continue
      const source: PatternRangeSource = { bars: [] }
      let anchor: number | undefined, pointer: number | undefined
      const choose = (time: number) => {
        const end = Math.min(periodEnd(Math.max(anchor!, time), timeframe.value), cutoff())
        range.value = { start: Math.min(anchor!, time), end }
        paint()
      }
      const down = (event: PointerEvent) => {
        if (!open.value || !picking.value || currentCell()?.id !== cell.id || event.button !== 0 || !event.isPrimary) return
        const time = source.pointAt?.(event.clientX, event.clientY)
        if (time === undefined || periodEnd(time, timeframe.value) > cutoff()) return
        event.preventDefault(); event.stopImmediatePropagation()
        clearResult()
        anchor = time; pointer = event.pointerId; cell.host.setPointerCapture(event.pointerId); choose(time)
      }
      const move = (event: PointerEvent) => {
        if (pointer !== event.pointerId || anchor === undefined) return
        event.preventDefault(); event.stopImmediatePropagation()
        const time = source.pointAt?.(event.clientX, event.clientY)
        if (time !== undefined && periodEnd(time, timeframe.value) <= cutoff()) choose(time)
      }
      const up = (event: PointerEvent) => {
        if (pointer !== event.pointerId) return
        event.preventDefault(); event.stopImmediatePropagation()
        if (cell.host.hasPointerCapture(event.pointerId)) cell.host.releasePointerCapture(event.pointerId)
        pointer = undefined; anchor = undefined; picking.value = false
      }
      const cancel = () => { pointer = undefined; anchor = undefined; picking.value = false }
      const off = [
        cell.chart.on('load:start', () => { cancel(); range.value = undefined; tick.value = undefined; revision.value++; paint() }),
        cell.chart.on('load:end', () => { revision.value++ }),
        cell.chart.on('history:complete', () => { revision.value++ }),
        cell.chart.on('bar', bar => {
          if (currentCell()?.id !== cell.id) return
          const tf = timeframes[cell.timeframe] ?? cell.timeframe
          if(isTickTimeframe(tf))return
          tick.value = { cell: cell.id, timeframe: tf, bar: { ...bar, closeTime: periodEnd(bar.time, tf), closed: periodEnd(bar.time, tf) <= cutoff() } }
          revision.value++
        }),
      ]
      cell.host.addEventListener('pointerdown', down, true); cell.host.addEventListener('pointermove', move, true)
      cell.host.addEventListener('pointerup', up, true); cell.host.addEventListener('pointercancel', cancel, true)
      layers.set(cell.id, { renderer, source, remove: () => {
        off.forEach(remove => remove()); cancel(); renderer.setNativeData(PATTERN_RANGE_LAYER, undefined)
        cell.host.removeEventListener('pointerdown', down, true); cell.host.removeEventListener('pointermove', move, true)
        cell.host.removeEventListener('pointerup', up, true); cell.host.removeEventListener('pointercancel', cancel, true)
      } })
    }
    revision.value++; paint()
  }
  const stopWorkspace = watch(deps.workspace, (workspace, _, cleanup) => {
    attach()
    const off = workspace ? [workspace.on('cell:created', attach), workspace.on('cell:destroyed', attach), workspace.on('layout:changed', attach),
      workspace.on('cell:active', () => { range.value = undefined; picking.value = false; revision.value++; paint() }),
      workspace.on('state:changed', () => { revision.value++; paint() })] : []
    cleanup(() => { off.forEach(remove => remove()); for (const layer of layers.values()) layer.remove(); layers.clear() })
  }, { immediate: true, flush: 'sync' })
  const stopOpen = watch(open, () => { if (!open.value) picking.value = false; paint(); if (open.value) schedule() })
  function schedule() {
    clearTimeout(poll)
    if (!disposed && !paused && open.value && ['queued', 'running'].includes(job.value?.status ?? '')) poll = setTimeout(() => void refresh(), 700)
  }
  async function refresh() {
    if (!job.value || disposed || paused || !open.value) return
    const epoch = generation, id = job.value.id
    try {
      const value = await chartApi.patternSearch(id)
      if (epoch === generation && !disposed && job.value?.id === id) { job.value = value; error.value = value.error ?? '' }
    } catch (cause) { if (epoch === generation && !disposed) error.value = cause instanceof Error ? cause.message : String(cause) }
    finally { schedule() }
  }
  async function search() {
    if (!symbol.value || busy.value || disposed) return
    if (!available.value) { error.value = cw('patternBtcOnly'); return }
    const count = Number(bars.value)
    if (!range.value && (!Number.isInteger(count) || count < 12 || count > 500)) { error.value = cw('patternBarLimit'); return }
    const query = preview.value
    const end = range.value?.end ?? query[query.length - 1]?.closeTime ?? cutoff()
    const searchStart = lookback.value === 'custom' ? new Date(searchFrom.value + 'T00:00:00').getTime()
      : lookback.value === 'all' ? 0 : Math.max(0, end - Number(lookback.value) * 86400000)
    const searchEnd = lookback.value === 'custom' && searchTo.value ? new Date(searchTo.value + 'T00:00:00').getTime() + 86400000 : undefined
    if (!Number.isFinite(searchStart) || (searchEnd !== undefined && !(searchEnd > searchStart))) { error.value = cw('patternDateRangeError'); return }
    saveDefaults()
    const body: PatternSearchRequest = { symbol: symbol.value.id, timeframe: timeframe.value, end, bars: count, horizon: Number(horizon.value),
      top_k: 10, match_amplitude: matchAmplitude.value,
      ...(range.value ? { start: range.value.start } : {}),
      search_start: searchStart, ...(searchEnd !== undefined ? { search_end: searchEnd } : {}) }
    const epoch = ++generation
    snapshot.value = query.map(bar => ({ ...bar }))
    request?.abort(); request = new AbortController(); submitting.value = true; error.value = ''; selected.value = 0
    try {
      const value = await chartApi.startPatternSearch(body, request.signal)
      if (epoch !== generation || disposed || body.symbol !== symbol.value?.id || body.timeframe !== timeframe.value ||
          (deps.replay.active.value && body.end > deps.replay.now.value)) {
        void chartApi.cancelPatternSearch(value.id).catch(() => {}); return
      }
      job.value = value; schedule()
    } catch (cause) { if (epoch === generation && !disposed) error.value = cause instanceof Error ? cause.message : String(cause) }
    finally { if (epoch === generation) submitting.value = false }
  }
  async function cancel() {
    if (!job.value || cancelling.value) return
    const epoch = generation, id = job.value.id
    cancelling.value = true
    try { const value = await chartApi.cancelPatternSearch(id); if (epoch === generation && !disposed) job.value = value }
    catch (cause) { if (!disposed) error.value = String(cause) }
    finally { cancelling.value = false }
  }
  function setPaused(value: boolean) { paused = value; if (value) clearTimeout(poll); else schedule() }
  function clearResult() {
    if (busy.value) return
    generation++; clearTimeout(poll); job.value = undefined; snapshot.value = undefined; selected.value = 0; error.value = ''
  }
  function saveDefaults() {
    writePatternDefaults({ bars: Number(bars.value), lookback: lookback.value, horizon: Number(horizon.value), matchAmplitude: matchAmplitude.value,
      searchFrom: searchFrom.value, searchTo: searchTo.value })
  }
  function saveSettings() { saveDefaults(); clearResult(); paint() }
  const stopContext = watch(() => [symbol.value?.id ?? '', timeframe.value].join('|'), () => {
    if (!available.value) { open.value=false; picking.value=false; range.value=undefined; paint() }
    if (!job.value || (job.value.request.symbol === symbol.value?.id && job.value.request.timeframe === timeframe.value)) return
    if (busy.value) void chartApi.cancelPatternSearch(job.value.id).catch(() => {})
    generation++; clearTimeout(poll); job.value = undefined; snapshot.value = undefined; tick.value = undefined; submitting.value = false; error.value = ''; range.value = undefined; paint()
  })
  const stopReplay = watch(() => [deps.replay.active.value, deps.replay.now.value] as const, ([active, now], previous) => {
    if (active && job.value && (job.value.request.end > now || previous?.[0] !== active)) {
      if (busy.value) void chartApi.cancelPatternSearch(job.value.id).catch(() => {})
      generation++; clearTimeout(poll); job.value = undefined; snapshot.value = undefined; submitting.value = false; error.value = ''; range.value = undefined; paint()
    }
  })
  function key(event: KeyboardEvent) { if (event.key === 'Escape' && picking.value) { picking.value = false; event.preventDefault(); event.stopImmediatePropagation() } }
  document.addEventListener('keydown', key, true)
  function dispose() {
    disposed = true; generation++; clearTimeout(poll); request?.abort(); stopOpen(); stopWorkspace(); stopReplay(); stopContext()
    if (job.value && busy.value) void chartApi.cancelPatternSearch(job.value.id).catch(() => {})
    document.removeEventListener('keydown', key, true)
  }
  return { open, picking, bars, lookback, horizon, matchAmplitude, searchFrom, searchTo, range, job, selected, error, submitting, cancelling,
    symbol, available, timeframe, timeZone, preview, query, current, cutoff, busy, result, match, stale, percent, search, cancel, saveSettings, setPaused, dispose,
    show() { if(!available.value)return;open.value = !open.value }, clearRange() { range.value = undefined; picking.value = false; clearResult(); paint() },
    pick() { if(busy.value)return;picking.value = !picking.value; if (picking.value) error.value = '' } }
}
export type WorkspacePatterns = ReturnType<typeof createWorkspacePatterns>
