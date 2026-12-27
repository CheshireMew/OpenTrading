import type { Vela } from '@luxalgo/vela'
import type { ChartCell } from '@luxalgo/vela/workspace'
import { WorkspaceRenderer } from './chartPresentation'
import { registerWorkspaceDrawingDefaults } from './drawingDefaults'
import { registerMovingAverageDefinitions } from './movingAverages'
import { registerNativeIndicatorHistory } from './nativeIndicatorHistory.mjs'
import { registerVolumeProfileDefinition, upgradeVolumeProfileInputs, volumeProfileRuntime } from './volumeProfile'
import { registerWorkspaceIndicatorDefinitions } from './workspaceIndicatorDefinitions'

export const DIRECT_CHART_MOTION = { zoom: false, pan: false, autoscale: false, scroll: false } as const

// Vela installs its built-ins when the first chart is constructed. The registry
// is global, so visiting a preview first must install the same definitions.
export function registerChartDefaults() {
  registerMovingAverageDefinitions()
  registerNativeIndicatorHistory()
  registerWorkspaceIndicatorDefinitions()
  registerVolumeProfileDefinition()
  registerWorkspaceDrawingDefaults()
}

export function separateVolumePane(chart: Vela) {
  const price = chart.panes.list().find(pane => pane.kind === 'price')
  const volume = chart.indicators().find(indicator => indicator.nativeType === 'volume')
  if (price && volume && price.indicators.some(indicator => indicator.id === volume.id)) {
    volume.moveTo({ newPane: { after: price.id } })
  }
}

export function pauseVolumeProfile(chart: Vela, paused: boolean) {
  const runtime = volumeProfileRuntime(chart.data)
  if (runtime.paused === paused) return
  runtime.paused = paused
  for (const update of runtime.actions) update()
}

export function configureChartCell(cell: ChartCell, options: {
  paused: boolean
  replayTime?: () => number | undefined
  onError: (error: unknown) => void
}) {
  const { chart } = cell
  const renderer = () => WorkspaceRenderer.forHost(cell.host)
  const profile = volumeProfileRuntime(chart.data)
  profile.paused = options.paused
  profile.replayTime = options.replayTime
  profile.timezone = () => renderer()?.getConfig().timeScale.timezone ?? 'Asia/Shanghai'
  profile.visibleRange = () => chart.getVisibleRange()
  profile.sourceBars = () => renderer()?.sourceBars ?? []
  profile.onError = options.onError
  cell.resetView = () => {
    chart.renderer.set('autoScale', true)
    renderer()?.frameRecentCandles()
  }
  // The automatic volume study may mount after loading or be restored later.
  const sync = () => { separateVolumePane(chart); upgradeVolumeProfileInputs(chart) }
  sync()
  const offAdded = chart.on('indicator:added', sync)
  const offInputs = chart.on('indicator:inputs', () => upgradeVolumeProfileInputs(chart))
  return () => { offAdded(); offInputs() }
}
