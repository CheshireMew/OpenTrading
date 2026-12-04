import { watch, type Ref } from 'vue'
import { VelaWorkspace } from '@luxalgo/vela/workspace'
import type { BarRange, DataProvider, OHLCV, Vela } from '@luxalgo/vela'
import { WorkspaceRenderer, chartTheme } from './chartPresentation'
import { bindWorkspaceRenderer } from './persistence'
import { OpenTradingPineEngine } from './pineEngine'
import { workspaceDrawingOptions } from './drawingToolCatalog'
import type { ChartSymbol } from './api'

export function mountFloatingChart(document: Document, deps: {
  workspace: Ref<VelaWorkspace | undefined>
  symbols: Readonly<Ref<ChartSymbol[]>>
  theme: Readonly<Ref<'light' | 'dark'>>
  clock: () => number | undefined
  offline: () => boolean
  onError: (error: unknown) => void
}) {
  const root = document.createElement('div')
  root.className = 'chart-workspace cw-floating-surface'
  const host = document.createElement('div')
  host.className = 'cw-chart'
  root.append(host); document.body.append(root)
  const window = document.defaultView!
  let preview: VelaWorkspace | undefined, source: Vela | undefined
  let sourceOff: Array<() => void> = [], workspaceOff: Array<() => void> = []
  let frame = 0, disposed = false

  function rebuild() {
    if (disposed) return
    try {
      const workspace = deps.workspace.value
      if (!workspace) return
      const active = workspace.active, chart = active.chart
      const state = workspace.getState(), seed = state.charts.find(cell => cell.id === active.id)
      if (!seed) return
      const resolution = chart.data.resolve(chart.market.symbol ?? '')
      const provider = !deps.offline() && resolution ? chart.data.providerInstance(resolution.provider) : undefined
      const snapshot = (range: BarRange) => {
        const bars = (WorkspaceRenderer.forHost(active.host)?.barsSnapshot ?? []).filter(bar =>
          (range.from === undefined || bar.time >= range.from) && (range.to === undefined || bar.time <= range.to))
        return range.limit === undefined ? bars : bars.slice(-range.limit)
      }
      const isCurrentMarket = (ticker: string, timeframe: string) => ticker === resolution?.ticker && timeframe === seed.timeframe
      // Each view owns its subscriptions. Only the main workspace owns the provider.
      const shared = provider && new Proxy(provider, {
        get(target, key) {
          if (key === 'destroy') return () => {}
          if (key === 'getBars') return async (ticker: string, timeframe: string, range: BarRange) =>
            isCurrentMarket(ticker, timeframe) ? snapshot(range) : target.getBars(ticker, timeframe, range)
          if (key === 'getBarsProgressive') return async (ticker: string, timeframe: string, range: BarRange,
            onBatch: (bars: OHLCV[]) => void, options?: { signal?: AbortSignal }) => {
            if (options?.signal?.aborted) return []
            if (!isCurrentMarket(ticker, timeframe)) return target.getBarsProgressive
              ? target.getBarsProgressive(ticker, timeframe, range, onBatch, options) : target.getBars(ticker, timeframe, range)
            const bars = snapshot(range); onBatch(bars); return bars
          }
          const value = Reflect.get(target, key, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as DataProvider | undefined
      preview?.destroy()
      const current = preview = new VelaWorkspace(host, {
        layout: false, symbol: seed.symbol, timeframe: seed.timeframe, bars: seed.bars,
        ...(!shared ? { data: WorkspaceRenderer.forHost(active.host)?.barsSnapshot ?? [] } : {}),
        live: !!shared, theme: chartTheme(deps.theme.value), renderer: WorkspaceRenderer,
        volume: false, watermark: false, timezone: state.timezone,
        animations: { zoom: false, pan: false, autoscale: false, scroll: false },
        layoutMode: 'desktop', persist: false, autofocus: false,
        topbar: { left: [], right: [] }, bottombar: false, drawingToolbar: false,
        drawings: workspaceDrawingOptions(),
        ...(shared && resolution ? { providers: { [resolution.provider]: () => shared } } : {}),
        engines: { pine: () => new OpenTradingPineEngine(() => deps.symbols.value, deps.clock) },
      })
      bindWorkspaceRenderer(current.active.chart, current.active.host)
      // The mini window has its own readable scale; opening it never resizes the main chart.
      const ext = { ...seed.ext }
      delete ext['opentrading.viewport']
      current.applyState({ ...state, layout: '1', activeCellId: current.active.id,
        charts: [{ ...seed, id: current.active.id, ext }], panels: undefined, sync: {}, ext: undefined })
      void current.active.chart.ready().then(() => {
        if (preview === current && !disposed) current.resize()
      }).catch(deps.onError)
    } catch (error) { deps.onError(error) }
  }
  function schedule() {
    if (disposed || frame) return
    frame = window.requestAnimationFrame(() => { frame = 0; rebuild() })
  }
  function syncAppearance() {
    if (disposed || !preview || !source) return
    preview.setTheme(chartTheme(deps.theme.value))
    preview.active.chart.renderer.applyConfig(source.renderer.getConfig())
  }
  function syncDrawings() {
    if (!disposed && preview && source) preview.active.chart.drawings.fromJSON(source.drawings.toJSON())
  }
  function bindSource() {
    sourceOff.splice(0).forEach(off => off())
    source = deps.workspace.value?.active.chart
    if (source) {
      for (const event of ['market:changed', 'load:end', 'indicator:added', 'indicator:removed',
        'indicator:inputs', 'indicator:visibility', 'indicator:moved', 'pane:changed'] as const) sourceOff.push(source.on(event, schedule))
      for (const event of ['drawing:created', 'drawing:edited', 'drawing:removed'] as const) sourceOff.push(source.on(event, syncDrawings))
      sourceOff.push(source.renderer.onConfigChanged(syncAppearance))
    }
    schedule()
  }
  const stopWorkspace = watch(deps.workspace, workspace => {
    workspaceOff.splice(0).forEach(off => off())
    if (workspace) workspaceOff.push(workspace.on('cell:active', bindSource), workspace.on('layout:changed', bindSource))
    bindSource()
  }, { immediate: true })
  const stopTheme = watch(deps.theme, syncAppearance)
  return {
    resize: () => preview?.resize(),
    dispose() {
      disposed = true
      window.cancelAnimationFrame(frame)
      stopWorkspace(); stopTheme()
      sourceOff.splice(0).forEach(off => off()); workspaceOff.splice(0).forEach(off => off())
      preview?.destroy(); root.remove()
    },
  }
}
