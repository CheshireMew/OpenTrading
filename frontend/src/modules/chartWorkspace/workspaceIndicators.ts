import { computed, ref, watch, type Ref } from 'vue'
import type { Vela, InputValue } from '@luxalgo/vela'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { registerStatePersistence } from '@luxalgo/vela/plugin'
import { nativeShortcutSettings } from './indicatorPreferences'

export const WORKSPACE_INDICATORS = [
  { type: 'sma', label: 'MA', name: 'sma' },
  { type: 'ema', label: 'EMA', name: 'ema' },
  { type: 'rsi', label: 'RSI', name: 'rsi' },
  { type: 'volume', label: 'VOL', name: 'volume' },
  { type: 'vpvr', label: 'VRVP', name: 'vpvr' },
  { type: 'tpo-periodic', label: 'TPO', name: 'tpoPeriodic' },
  { type: 'tpo-session', label: 'STPO', name: 'tpoSessionStudy' },
  { type: 'bollinger-bands', label: 'BOLL', name: 'boll' },
  { type: 'macd', label: 'MACD', name: 'macd' },
  { type: 'average-true-range', label: 'ATR', name: 'atr' },
  { type: 'vwap', label: 'VWAP', name: 'vwap' },
  { type: 'average-directional-index', label: 'ADX', name: 'adx' },
] as const

type IndicatorInputs = Record<string, InputValue>
const inactive = new WeakMap<Vela, Map<string, IndicatorInputs[]>>()
function preferences(chart: Vela) {
  let saved = inactive.get(chart)
  if (!saved) { saved = new Map(); inactive.set(chart, saved) }
  return saved
}
// Keep disabled studies' settings in the layout without leaving empty panes on the chart.
export const INDICATOR_SHORTCUTS_KEY = 'opentrading.indicatorShortcuts'
registerStatePersistence({
  key: INDICATOR_SHORTCUTS_KEY, scope: 'cell',
  serialize: ctx => Object.fromEntries(preferences(ctx.chart)),
  restore(payload, ctx) {
    const saved = new Map<string, IndicatorInputs[]>()
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      for (const [type, inputs] of Object.entries(payload)) {
        if (WORKSPACE_INDICATORS.some(item => item.type === type) && Array.isArray(inputs) &&
          inputs.every(value => value && typeof value === 'object' && !Array.isArray(value))) saved.set(type, inputs)
      }
    }
    inactive.set(ctx.chart, saved)
  },
})

// Shortcuts and the picker share one set of SDK listeners per workspace.
const observers = new WeakMap<VelaWorkspace, ReturnType<typeof observeIndicators>>()

function observeIndicators(workspace: VelaWorkspace) {
  const listeners = new Set<() => void>()
  const refresh = () => listeners.forEach(listener => listener())
  const chartOffs = new Map<Vela, (() => void)[]>()
  function bindCells() {
    const cells = workspace.cells()
    for (const [chart, offs] of chartOffs) {
      if (cells.some(cell => cell.chart === chart)) continue
      offs.forEach(off => off())
      chartOffs.delete(chart)
    }
    for (const { chart } of cells) {
      if (!chartOffs.has(chart)) chartOffs.set(chart, [
        chart.on('indicator:added', refresh), chart.on('indicator:removed', refresh),
        chart.on('indicator:visibility', refresh),
      ])
    }
    refresh()
  }
  const offs = [workspace.on('cell:active', refresh), workspace.on('cell:created', bindCells),
    workspace.on('layout:changed', bindCells), workspace.on('state:changed', bindCells)]
  bindCells()
  return (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size) return
      observers.delete(workspace)
      offs.forEach(off => off())
      for (const subscriptions of chartOffs.values()) subscriptions.forEach(off => off())
      chartOffs.clear()
    }
  }
}

export function watchWorkspaceIndicators(source: Readonly<Ref<VelaWorkspace | undefined>>) {
  const revision = ref(0)
  const refresh = () => { revision.value++ }
  const dispose = watch(source, (workspace, _, onCleanup) => {
    if (workspace) {
      const subscribe = observers.get(workspace) ?? observeIndicators(workspace)
      observers.set(workspace, subscribe)
      onCleanup(subscribe(refresh))
    }
    refresh()
  }, { immediate: true, flush: 'sync' })
  return { revision, refresh, dispose }
}

export function createWorkspaceIndicators(deps: {
  workspace: Readonly<Ref<VelaWorkspace | undefined>>
  onError: (error: unknown) => void
}) {
  const { revision, refresh, dispose } = watchWorkspaceIndicators(deps.workspace)
  const selected = computed(() => {
    revision.value
    return new Set(deps.workspace.value?.active?.chart.indicators()
      .filter(handle => handle.visible && handle.nativeType)
      .map(handle => handle.nativeType) ?? [])
  })
  function toggle(type: string) {
    const workspace = deps.workspace.value
    if (!workspace || !WORKSPACE_INDICATORS.some(item => item.type === type)) return
    try {
      const chart = workspace.active.chart, saved = preferences(chart)
      const handles = chart.indicators().filter(handle => handle.nativeType === type)
      if (handles.some(handle => handle.visible)) {
        saved.set(type, handles.map(handle => ({ ...handle.inputValues() })))
        for (const handle of handles) handle.remove()
      } else if (handles.length) {
        // Reuse hidden instances from older layouts or the object list.
        for (const handle of handles) handle.setVisible(true)
      } else {
        const local = saved.get(type)
        const settings = nativeShortcutSettings(chart, type)
        const count = Math.max(1, local?.length ?? 0, settings.count)
        for (let index = 0; index < count; index++) {
          const before = new Set(chart.indicators().map(handle => handle.id))
          workspace.context().addNativeIndicator(type)
          const inputs = local?.[index]
          if (!inputs) continue
          const handle = chart.indicators().find(handle => handle.nativeType === type && !before.has(handle.id))
          if (handle) settings.restore(handle, inputs)
        }
        saved.delete(type)
      }
      workspace.context().stateChanged()
      refresh()
    } catch (error) { deps.onError(error) }
  }
  return { selected, toggle, dispose }
}
