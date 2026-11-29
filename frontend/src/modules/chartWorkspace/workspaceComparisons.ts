import { computed, ref, watch, type Ref } from 'vue'
import { registerStatePersistence } from '@luxalgo/vela/plugin'
import type { ChartConfig, Vela } from '@luxalgo/vela'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import type { ChartSymbol } from './api'
import { COMPARISON_TYPE, comparisonRuntime, nextComparisonColor } from './comparisonSeries'
import { fromVela, timeframes } from './provider'
import { cw, symbolName } from './locale'

type Scale = ChartConfig['priceScale']
const previousScales = new WeakMap<Vela, Pick<Scale, 'mode' | 'log'>>()
const handles = (chart: Vela) => chart.indicators().filter(item => item.nativeType === COMPARISON_TYPE)
function syncScale(chart: Vela) {
  const config = chart.renderer.getConfig() as ChartConfig | null
  if (!config) return
  const shown = handles(chart).some(item => item.visible && item.inputValues().symbol !== fromVela(chart.market.symbol ?? ''))
  if (shown && !previousScales.has(chart)) {
    previousScales.set(chart, { mode: config.priceScale.mode, log: config.priceScale.log })
    chart.renderer.applyConfig({ priceScale: { mode: 'percent', log: false } })
    chart.renderer.set('autoScale', true)
  } else if (!shown && previousScales.has(chart)) {
    if (config.priceScale.mode === 'percent') chart.renderer.applyConfig({ priceScale: previousScales.get(chart) })
    previousScales.delete(chart)
    chart.renderer.set('autoScale', true)
  }
}
registerStatePersistence({ key: 'opentrading.comparisonScale', scope: 'cell',
  serialize: ctx => previousScales.get(ctx.chart) ?? null,
  restore(payload, ctx) {
    previousScales.delete(ctx.chart)
    const value = payload as Partial<Scale> | null
    if (value && ['price', 'percent', 'indexed'].includes(value.mode ?? '') && typeof value.log === 'boolean')
      previousScales.set(ctx.chart, { mode: value.mode!, log: value.log })
  },
})

export function createWorkspaceComparisons(deps: { workspace: Ref<VelaWorkspace | undefined>; symbols: Ref<ChartSymbol[]>; replayTime?: () => number | undefined; dirty: () => void; onError: (error: unknown) => void }) {
  const revision = ref(0)
  let paused = false
  const cleanups = new Map<Vela, () => void>()
  const cells = computed(() => { revision.value; return deps.workspace.value?.cells() ?? [] })
  function rows(chart: Vela) {
    const states = comparisonRuntime(chart.data).state.value
    return handles(chart).map(item => {
      const values = item.inputValues(), symbol = String(values.symbol)
      const info = deps.symbols.value.find(value => value.id === symbol)
      return { id: item.id, symbol, name: info ? symbolName(info) : String(values.name || symbol), color: String(values.color),
        visible: item.visible, ...(states[item.id] ?? { status: 'loading' as const }) }
    })
  }
  const activeItems = computed(() => { revision.value; const chart = deps.workspace.value?.active.chart; return chart ? rows(chart) : [] })
  const legends = computed(() => cells.value.map(cell => ({ id: cell.id, host: cell.host, items: rows(cell.chart) })))
  function configure() {
    const current = deps.workspace.value?.cells() ?? []
    for (const [chart, remove] of cleanups) if (!current.some(cell => cell.chart === chart)) {
      const runtime = comparisonRuntime(chart.data)
      runtime.paused = true
      for (const action of runtime.actions.values()) action.activity()
      remove(); cleanups.delete(chart)
    }
    for (const cell of current) {
      const chart = cell.chart
      if (cleanups.has(chart)) continue
      comparisonRuntime(chart.data).paused = paused
      comparisonRuntime(chart.data).replayTime = deps.replayTime
      comparisonRuntime(chart.data).visibleRange = () => chart.getVisibleRange()
      for (const action of comparisonRuntime(chart.data).actions.values()) action.activity()
      const changed = () => { syncScale(chart); revision.value++ }
      const off = [chart.on('indicator:added', changed), chart.on('indicator:removed', changed), chart.on('indicator:visibility', changed),
        chart.on('indicator:inputs', changed), chart.on('market:changed', changed)]
      cleanups.set(chart, () => off.forEach(stop => stop()))
    }
    revision.value++
  }
  const stop = watch(deps.workspace, (workspace, _, cleanup) => {
    if (!workspace) return
    configure()
    const off = [workspace.on('cell:created', configure), workspace.on('cell:destroyed', configure), workspace.on('layout:changed', configure),
      workspace.on('cell:active', () => revision.value++), workspace.on('state:changed', () => revision.value++)]
    cleanup(() => { off.forEach(remove => remove()); for (const remove of cleanups.values()) remove(); cleanups.clear() })
  }, { immediate: true, flush: 'sync' })
  function edit(cellId: string, id: string, action: 'toggle' | 'remove' | 'color' | 'retry', color?: string) {
    const chart = deps.workspace.value?.cells().find(cell => cell.id === cellId)?.chart
    const item = chart && handles(chart).find(value => value.id === id)
    if (!chart || !item) return
    if (action === 'toggle') item.setVisible(!item.visible)
    else if (action === 'remove') item.remove()
    else if (action === 'color' && color && /^#[\da-f]{6}$/i.test(color)) item.setInput('color', color)
    else if (action === 'retry') comparisonRuntime(chart.data).actions.get(id)?.refresh()
    syncScale(chart); revision.value++; deps.dirty()
  }
  function add(id: string) {
    const chart = deps.workspace.value?.active.chart
    if (!chart || id === fromVela(chart.market.symbol ?? '')) return
    const existing = handles(chart).find(item => item.inputValues().symbol === id)
    if (existing) { existing.setVisible(true); syncScale(chart); revision.value++; deps.dirty(); return }
    const info = deps.symbols.value.find(item => item.id === id)
    if (!info) return
    const timeframe = timeframes[chart.market.timeframe ?? '60'] ?? chart.market.timeframe ?? '1h'
    if (!info.timeframes.includes(timeframe)) { deps.onError(new Error(cw('unsupportedTimeframe', { symbol: symbolName(info), timeframe }))); return }
    const color = nextComparisonColor(handles(chart).map(item => String(item.inputValues().color)))
    chart.addNativeIndicator(COMPARISON_TYPE, { inputs: { symbol: info.id, name: symbolName(info), color } })
    syncScale(chart); revision.value++; deps.dirty()
  }
  function setPaused(value: boolean) {
    paused = value
    for (const cell of deps.workspace.value?.cells() ?? []) {
      const runtime = comparisonRuntime(cell.chart.data)
      runtime.paused = value
      for (const action of runtime.actions.values()) action.activity()
    }
  }
  return { activeItems, legends, add, edit, setPaused, dispose: stop }
}
export type WorkspaceComparisons = ReturnType<typeof createWorkspaceComparisons>
export type ComparisonRow = WorkspaceComparisons['activeItems']['value'][number]
