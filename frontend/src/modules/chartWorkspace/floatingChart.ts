import { watch, type Ref } from 'vue'
import { VelaWorkspace } from '@luxalgo/vela/workspace'
import type { BarRange, ChartConfig, DataProvider, IndicatorHandle, OHLCV, Vela } from '@luxalgo/vela'
import { applyPlotOverlayTokens } from '@luxalgo/vela/ui'
import { WorkspaceRenderer, chartTheme } from './chartPresentation'
import { bindWorkspaceRenderer } from './persistence'
import { OpenTradingPineEngine } from './pineEngine'
import { workspaceDrawingOptions } from './drawingToolCatalog'
import type { ChartSymbol } from './api'
import { drawingDisplay } from './drawingDisplay'

const presentationFeatures = ['logScale', 'scaleMode', 'invertScale', 'scalePriceOnly', 'autoScale',
  'currentPriceLine', 'priceLabel', 'countdown', 'gridlines', 'axisLabels', 'candleVisible', 'candleZOrder',
  'upColor', 'downColor', 'glow', 'priceStyle', 'priceBaseline', 'indicatorTitles', 'indicatorValues',
  'timezone', 'tradeMarkers', 'marks', 'highlights', 'sessionZones'] as const
type PaneScale = { id: string; kind: 'price' | 'study'; mode: string; log: boolean; invert: boolean; auto: boolean; top: number; height: number }

export function mountFloatingChart(document: Document, deps: {
  workspace: Ref<VelaWorkspace | undefined>
  symbols: Readonly<Ref<ChartSymbol[]>>
  theme: Readonly<Ref<'light' | 'dark'>>
  label: Readonly<Ref<string>>
  clock: () => number | undefined
  offline: () => boolean
  onError: (error: unknown) => void
}) {
  const root = document.createElement('div')
  root.className = 'chart-workspace cw-floating-surface'
  const host = document.createElement('div')
  host.className = 'cw-chart'
  const caption = document.createElement('div')
  caption.className = 'cw-floating-caption'
  root.append(host, caption); document.body.append(root)
  const window = document.defaultView!
  let preview: VelaWorkspace | undefined, source: Vela | undefined
  let sourceOff: Array<() => void> = [], workspaceOff: Array<() => void> = []
  let previewOff: Array<() => void> = []
  let frame = 0, disposed = false
  const presentationValues = new Map<string, string | undefined>()
  const paneIds = new Map<string, string>()
  const stopLabel = watch(deps.label, label => { caption.textContent = label }, { immediate: true })

  function syncCaptionAppearance() {
    applyPlotOverlayTokens(caption, chartTheme(deps.theme.value), preview?.active.chart.renderer.getConfig())
  }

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
      const sourceBars = () => {
        const renderer = WorkspaceRenderer.forHost(active.host)
        return renderer?.sourceBars.length ? renderer.sourceBars : renderer?.barsSnapshot ?? []
      }
      const snapshot = (range: BarRange) => {
        // Feed raw bars: reusing painted Heikin Ashi/Renko bars would transform them twice.
        const bars = sourceBars().filter(bar =>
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
      previewOff.splice(0).forEach(off => off())
      preview?.destroy()
      paneIds.clear(); presentationValues.clear()
      const current = preview = new VelaWorkspace(host, {
        layout: false, symbol: seed.symbol, timeframe: seed.timeframe, bars: seed.bars,
        ...(!shared ? { data: sourceBars().slice() } : {}),
        live: !!shared, theme: chartTheme(deps.theme.value), renderer: WorkspaceRenderer,
        nativeBackend: 'canvas2d',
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
      for (const handle of current.active.chart.indicators()) previewOff.push(handle.on('ready', () => {
        if (preview === current && !disposed) { syncPresentation(true); syncDrawings() }
      }))
      syncPresentation(true)
      syncDrawings()
      syncCaptionAppearance()
      void current.active.chart.ready().then(() => {
        if (preview === current && !disposed) { syncPresentation(true); syncDrawings(); current.resize(); syncCaptionAppearance() }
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
    const config = source.renderer.getConfig() as ChartConfig
    // Cosmetic edits must not reset the mini window's independent candle spacing.
    const { spacing: _spacing, ...series } = config.series
    preview.active.chart.renderer.applyConfig({ ...config, series, stacking: { candles: config.stacking.candles, series: {} } })
    syncPresentation(true)
    syncCaptionAppearance()
  }
  function syncPresentation(force = false) {
    if (disposed || !preview || !source) return
    const target = preview.active.chart
    for (const feature of presentationFeatures) {
      const value = source.renderer.get(feature), serialized = JSON.stringify(value)
      if (force || presentationValues.get(feature) !== serialized) {
        if (value !== undefined && JSON.stringify(target.renderer.get(feature)) !== serialized) {
          if (feature === 'timezone') preview.setTimezone(String(value))
          else if (feature === 'autoScale') target.renderer.set(feature, { pane: 'price', value })
          else target.renderer.set(feature, value)
        }
        presentationValues.set(feature, serialized)
      }
    }
    const display = drawingDisplay(source), destination = drawingDisplay(target)
    if (display && destination && (display.hidden !== destination.hidden || display.locked !== destination.locked))
      destination.apply({ hidden: display.hidden, locked: display.locked })
    syncPanes(force)
    const active = deps.workspace.value?.active
    const from = active && WorkspaceRenderer.forHost(active.host), to = WorkspaceRenderer.forHost(preview.active.host)
    if (from && to) {
      const alerts = JSON.stringify(from.priceAlerts.alerts)
      if (force || presentationValues.get('priceAlerts') !== alerts) {
        to.setPriceAlerts(from.priceAlerts.alerts.map(alert => ({ ...alert }))); presentationValues.set('priceAlerts', alerts)
      }
      const orders = { lines: from.replayOrders.lines, markers: from.replayOrders.markers ?? [] }, serialized = JSON.stringify(orders)
      if (force || presentationValues.get('orders') !== serialized) {
        to.setReplayOrders({ lines: orders.lines.map(line => ({ ...line })), markers: orders.markers.map(marker => ({ ...marker })) })
        presentationValues.set('orders', serialized)
      }
      const executions = JSON.stringify(from.accountTrades.trades)
      if (force || presentationValues.get('accountTrades') !== executions) {
        to.setAccountTrades(from.accountTrades.trades.map(trade => ({ ...trade })))
        presentationValues.set('accountTrades', executions)
      }
    }
  }
  function indicatorMap() {
    const mapped = new Map<string, IndicatorHandle>(), used = new Set<string>()
    const targets = preview?.active.chart.indicators() ?? []
    for (const handle of source?.indicators() ?? []) {
      // Native instances receive new ids when the preview is rebuilt; match their ledger order.
      const peer = targets.find(candidate => !used.has(candidate.id) && (handle.nativeType
        ? candidate.nativeType === handle.nativeType
        : candidate.id === handle.id && candidate.source === handle.source))
      if (peer) { mapped.set(handle.id, peer); used.add(peer.id) }
    }
    return mapped
  }
  function syncPanes(force: boolean) {
    if (!preview || !source) return
    const target = preview.active.chart, mapped = indicatorMap(), panes = source.panes.list()
    const layout = JSON.stringify(panes)
    if (force || presentationValues.get('paneLayout') !== layout) {
      paneIds.clear(); paneIds.set('price', 'price')
      // Moving an indicator can change the panes between lookups.
      const paneFor = (indicator: IndicatorHandle) =>
        target.panes.list().find(pane => pane.indicators.some(member => member.id === indicator.id))
      for (const pane of panes) {
        const members = pane.indicators.map(item => ({ ...item, peer: mapped.get(item.id) }))
        if (members.some(item => !item.peer)) return
        let id = 'price'
        if (pane.kind === 'study') {
          const master = members.find(item => !item.ownScale) ?? members[0]
          if (!master?.peer) continue
          const home = paneFor(master.peer)
          const expected = new Set(members.map(item => item.peer!.id))
          const own = home?.indicators.find(item => item.id === master.peer!.id)?.ownScale
          if (!home || home.kind === 'price' || own || home.indicators.some(item => !expected.has(item.id)))
            master.peer.moveTo({ newPane: true })
          const destination = paneFor(master.peer)
          if (!destination || destination.kind !== 'study') return
          id = destination.id
        }
        paneIds.set(pane.id, id)
        for (const member of members) {
          const home = paneFor(member.peer!)
          if (home?.id !== id || home.indicators.find(item => item.id === member.peer!.id)?.ownScale !== member.ownScale)
            member.peer!.moveTo({ pane: id, ownScale: member.ownScale })
        }
      }
      for (const [index, pane] of panes.entries()) {
        const id = paneIds.get(pane.id)
        if (!id) continue
        let position = target.panes.list().findIndex(item => item.id === id)
        while (position > index) { target.panes.move(id, 'up'); position-- }
        if (target.panes.list().find(item => item.id === id)?.collapsed !== pane.collapsed) target.panes.collapse(id, pane.collapsed)
      }
      const maximized = panes.find(pane => pane.maximized), id = maximized ? paneIds.get(maximized.id) ?? null : null
      if ((target.panes.list().find(pane => pane.maximized)?.id ?? null) !== id) target.panes.maximize(id)
      presentationValues.set('paneLayout', layout)
    }
    const sourceScales = source.renderer.get('paneScales') as PaneScale[], destinationScales = target.renderer.get('paneScales') as PaneScale[]
    if (panes.every(pane => !pane.collapsed && !pane.maximized) && sourceScales.every(pane => pane.height > 0)) {
      const totalHeight = sourceScales.reduce((sum, pane) => sum + pane.height, 0)
      const weights = sourceScales.map(pane => ({ ...pane, weight: pane.height / totalHeight }))
      const key = JSON.stringify(weights.map(pane => [pane.id, Math.round(pane.weight * 1000000)]))
      if (force || presentationValues.get('paneHeights') !== key) {
        const renderer = WorkspaceRenderer.forHost(preview.active.host)
        for (const pane of weights) {
          const id = paneIds.get(pane.id), order = target.panes.list().findIndex(item => item.id === id)
          if (id && order >= 0) renderer?.ensurePane({ id, kind: pane.kind, order, heightWeight: pane.weight })
        }
        presentationValues.set('paneHeights', key)
      }
    }
    for (const pane of sourceScales) {
      const id = paneIds.get(pane.id), destination = destinationScales.find(item => item.id === id)
      if (!id || !destination || pane.kind === 'price') continue
      for (const [feature, value] of [['scaleMode', pane.mode], ['logScale', pane.log], ['invertScale', pane.invert], ['autoScale', pane.auto]] as const) {
        const key = `${pane.id}:${feature}`, serialized = JSON.stringify(value)
        if (force || presentationValues.get(key) !== serialized) {
          target.renderer.set(feature, feature === 'scaleMode' ? { pane: id, mode: value } : { pane: id, value })
          presentationValues.set(key, serialized)
        }
      }
    }
    for (const { id, z } of source.renderer.get('seriesOrder') as { id: string; z: number }[]) {
      const peer = mapped.get(id), key = `seriesOrder:${id}`
      if (peer && (force || presentationValues.get(key) !== String(z))) {
        target.renderer.set('seriesOrder', { id: peer.id, z }); presentationValues.set(key, String(z))
      }
    }
  }
  function syncDrawings() {
    if (!disposed && preview && source) {
      const drawings = source.drawings.toJSON()
      preview.active.chart.drawings.fromJSON({ ...drawings,
        drawings: drawings.drawings.map(item => ({ ...item, paneId: paneIds.get(item.paneId) ?? item.paneId })) })
    }
  }
  function bindSource() {
    sourceOff.splice(0).forEach(off => off())
    const active = deps.workspace.value?.active
    source = active?.chart
    presentationValues.clear()
    if (source) {
      for (const event of ['market:changed', 'load:end', 'indicator:added', 'indicator:removed',
        'indicator:inputs', 'indicator:visibility'] as const) sourceOff.push(source.on(event, schedule))
      for (const event of ['indicator:moved', 'pane:changed', 'pane:moved'] as const)
        sourceOff.push(source.on(event, () => { syncPresentation(); syncDrawings() }))
      for (const event of ['drawing:created', 'drawing:edited', 'drawing:removed'] as const) sourceOff.push(source.on(event, syncDrawings))
      sourceOff.push(source.renderer.onConfigChanged(syncAppearance))
      sourceOff.push(source.on('theme:changed', syncAppearance))
      sourceOff.push(source.on('script:run', event => { if (event.cause === 'code') schedule() }))
      const renderer = active && WorkspaceRenderer.forHost(active.host)
      if (renderer) sourceOff.push(renderer.onPresentationChange(() => syncPresentation()), renderer.onPriceScaleChange(() => syncPresentation()))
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
      stopWorkspace(); stopTheme(); stopLabel()
      sourceOff.splice(0).forEach(off => off()); workspaceOff.splice(0).forEach(off => off())
      previewOff.splice(0).forEach(off => off())
      preview?.destroy(); root.remove()
    },
  }
}
