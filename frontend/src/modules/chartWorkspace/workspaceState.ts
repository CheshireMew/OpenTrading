import { type Ref } from 'vue'
import { type VelaWorkspace } from '@luxalgo/vela/workspace'
import { fromVela, velaSymbol } from './provider'
import { stableTemplateStudies } from './indicatorTemplates'
import { type createWorkspaceReplay } from './workspaceReplay'
import { DIRECT_CHART_MOTION, separateVolumePane } from './workspaceChartCells'

export function createWorkspaceState(deps: {
  workspace: Ref<VelaWorkspace | undefined>
  sync: Ref<Record<string, boolean>>
  replay: ReturnType<typeof createWorkspaceReplay>
  applyMarkets(apply: () => void): void
  refreshIndicators(): void
  applyChartTheme(preserve: boolean): void
  projectActive(): void
  onError(error: unknown): void
}) {
  const { workspace, sync, replay, applyChartTheme, projectActive } = deps
  function snapshot() {
    const state = workspace.value?.getState()
    if(state)state.sync={...state.sync,drawings:sync.value.drawings}
    if (state) for (const saved of state.charts) {
      if (saved.symbol && /^replay\d*:/.test(saved.symbol)) saved.symbol = velaSymbol(fromVela(saved.symbol))
      const live = workspace.value?.cells().find(cell => cell.id === saved.id)
      if (live) {
        saved.bars = live.chart.market.bars ?? saved.bars
        const stable = stableTemplateStudies(live.chart)
        if (stable) {
          saved.indicators = stable.indicators
          saved.ext = { ...saved.ext, 'opentrading.pine': stable.ext?.['opentrading.pine'] ?? [] }
        }
      }
    }
    return state ? { ...state, viewportSyncVersion: 1, replay:replay.snapshot() } : undefined
  }
  function restore(data: Record<string, any>) {
    // A background save/merge must never replace the running replay market.
    // Explicit layout selection exits replay in the page before restoring it.
    if (replay.active.value||replay.loading.value) return
    if (data.state) {
      const { viewportSyncVersion, ...state } = data.state
      // Older layouts saved the former linked-zoom default automatically.
      // Migrate it once; subsequent explicit sync choices are kept in snapshots.
      if (viewportSyncVersion !== 1) state.sync = { ...state.sync, viewport: false }
      sync.value.drawings=!!state.sync?.drawings
      state.sync={...state.sync,drawings:false}
      deps.applyMarkets(() => workspace.value?.applyState(state))
      deps.refreshIndicators()
    }
    // In-place layout restores keep the chart instance and overwrite its config.
    for (const cell of workspace.value?.cells() ?? []) {
      cell.chart.renderer.applyConfig({ animations: DIRECT_CHART_MOTION })
      separateVolumePane(cell.chart)
    }
    applyChartTheme(true)
    const state = workspace.value?.getState()
    if (state) for (const key of Object.keys(sync.value)) if(key!=='drawings')sync.value[key] = !!state.sync?.[key as 'symbol']
    projectActive()
    if(data.state?.replay)void replay.restoreSession(data.state.replay).catch(deps.onError)
  }
  return { snapshot, restore }
}
