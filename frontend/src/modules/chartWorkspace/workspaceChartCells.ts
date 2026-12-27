import { type Ref } from 'vue'
import { type VelaWorkspace } from '@luxalgo/vela/workspace'
import { type Vela } from '@luxalgo/vela'
import { WorkspaceRenderer } from './chartPresentation'
import { type ChartSymbol } from './api'
import { bindWorkspaceRenderer } from './persistence'
import { type createWorkspaceReplay } from './workspaceReplay'
import { type createWorkspaceCursor } from './workspaceCursor'
import { installCellTimeframe } from './cellTimeframes'
import { installChartHistory } from './chartHistory'
import { configureChartCell, DIRECT_CHART_MOTION } from './chartSetup'

export function createChartCells(deps: {
  workspace: Ref<VelaWorkspace | undefined>
  symbols: Ref<ChartSymbol[]>
  cursor: ReturnType<typeof createWorkspaceCursor>
  replay: ReturnType<typeof createWorkspaceReplay>
  historyByCell: Ref<Record<string, { loaded: number; state: string }>>
  activeCell: Ref<string>
  historyDepth: Ref<number>
  readonly paused: boolean
  readonly disposed: boolean
  setPeriod(period: string): Promise<void>
  dirty(): void
  viewportDirty(): void
  onError(error: unknown): void
}) {
  const { workspace, symbols, replay, cursor, setPeriod, activeCell, historyDepth, historyByCell, viewportDirty } = deps
  const configuredCharts = new WeakSet<Vela>()
  const cellTimeframes = new Map<string, () => void>()
  const cellHistories = new Map<string, ReturnType<typeof installChartHistory>>()
  function configureCells() {
    for (const cell of workspace.value?.cells() ?? []) {
      if (configuredCharts.has(cell.chart)) continue
      configureChartCell(cell, { paused: deps.paused, replayTime: replay.actualTime, onError: deps.onError })
      cellTimeframes.set(cell.id, installCellTimeframe(cell, {
        symbols,
        select: async timeframe => { workspace.value?.setActiveCell(cell.id); await setPeriod(timeframe) },
        onError: deps.onError,
      }))
      bindWorkspaceRenderer(cell.chart, cell.host)
      WorkspaceRenderer.forHost(cell.host)?.enableTradingSettings()
      WorkspaceRenderer.forHost(cell.host)?.onPriceScaleChange(viewportDirty)
      WorkspaceRenderer.forHost(cell.host)?.onPresentationChange(feature => { if (feature === 'defaultCandleSpacing') deps.dirty() })
      WorkspaceRenderer.forHost(cell.host)?.bindIndicatorInteraction({
        activate: () => workspace.value?.setActiveCell(cell.id),
        enabled: () => !cell.chart.drawings.getTool() && !cell.chart.drawings.getMode() &&
          ['cross', 'dot', 'arrow'].includes(cursor.mode.value),
      })
      // Pooled cells can carry animation settings from an older saved layout.
      cell.chart.renderer.applyConfig({ animations: DIRECT_CHART_MOTION })
      configuredCharts.add(cell.chart)
      // Indicator changes are immediate; the workspace's state event is delayed.
      // Capture them now so autosave cannot restore an already closed study.
      for (const event of ['indicator:added', 'indicator:removed', 'indicator:visibility', 'indicator:moved', 'indicator:inputs'] as const) {
        cell.chart.on(event, deps.dirty)
      }
      cell.chart.on('load:start', () => { historyByCell.value[cell.id] = { loaded: 0, state: 'loading' } })
      cell.chart.on('load:end', event => {
        const current = historyByCell.value[cell.id]
        historyByCell.value[cell.id] = { loaded: event.bars, state: current?.state ?? 'loading' }
      })
      cell.chart.on('history:progress', event => { historyByCell.value[cell.id] = { loaded: event.loaded, state: 'loading' } })
      cell.chart.on('history:complete', event => { historyByCell.value[cell.id] = { loaded: event.barsLoaded, state: event.reason } })
      const history = installChartHistory(cell.chart, {
        enabled: () => !deps.disposed && !deps.paused,
        onLoading: loaded => { historyByCell.value[cell.id] = { loaded, state: 'loading' } },
        onDepth: depth => { if (activeCell.value === cell.id) historyDepth.value = depth; deps.dirty() },
        onError: deps.onError,
      })
      const offViewport = WorkspaceRenderer.forHost(cell.host)?.onHistoryViewport(history.refresh)
      cellHistories.set(cell.id, { refresh: history.refresh, dispose: () => { offViewport?.(); history.dispose() } })
    }
  }
  function release({ id }: { id: string }) {
      cellTimeframes.get(id)?.(); cellTimeframes.delete(id)
      cellHistories.get(id)?.dispose(); cellHistories.delete(id)
  }
  function refresh() {
    for (const history of cellHistories.values()) history.refresh()
  }
  function dispose() {
    for (const dispose of cellTimeframes.values()) dispose()
    cellTimeframes.clear()
    for (const history of cellHistories.values()) history.dispose()
    cellHistories.clear()
  }
  return { configureCells, release, refresh, dispose }
}
