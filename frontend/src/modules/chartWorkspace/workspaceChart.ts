import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import { VelaWorkspace, type ChartCell } from '@luxalgo/vela/workspace'
import { type Vela, type OHLCV, type ChartConfig } from '@luxalgo/vela'
import { applyChartAppearance, chartTheme, WorkspaceRenderer } from './chartPresentation'
import { OpenTradingPineEngine } from './pineEngine'
import { OpenTradingProvider, fromVela, velaSymbol, velaTimeframe, timeframes } from './provider'
import { periodDuration } from './replayModel'
import {supportsTimeframe,isTickTimeframe} from './intervals.mjs'
import {isPriceChart} from './priceChartTypes'
import { stableTemplateStudies } from './indicatorTemplates'
import { installIndicatorPreferences } from './indicatorPreferences'
import { closeWorkspaceCell, registerReducedWorkspaceLayouts } from './workspaceCellClosing'
import { chartApi, type ChartSymbol, type PineRun } from './api'
import { bindWorkspaceRenderer, installMarketDrawings } from './persistence'
import { localizeChart } from './localize'
import { cw, formatDate, formatNumber } from './locale'
import { installDrawingToolbarIcons } from './drawingToolbarIcons'
import { createWorkspaceReplay } from './workspaceReplay'
import { createWorkspacePaper } from './workspacePaper'
import { createPaperJournal } from './paperJournal'
import { createWorkspaceCursor } from './workspaceCursor'
import { registerWorkspaceIndicatorDefinitions } from './workspaceIndicatorDefinitions'
import { registerMovingAverageDefinitions } from './movingAverages'
import {registerNativeIndicatorHistory} from './nativeIndicatorHistory.mjs'
import { installIndicatorHelp } from './indicatorHelp'
import { installChartStyleMenu } from './chartStyleMenu'
import { registerWorkspaceDrawingDefaults } from './drawingDefaults'
import { workspaceDrawingOptions } from './drawingToolCatalog'
import { installDrawingSettings } from './drawingSettings'
import { installDrawingToolbarUtilities } from './drawingToolbarUtilities'
import { installCellTimeframe } from './cellTimeframes'
import { installChartHistory } from './chartHistory'
import { createWorkspaceComparisons } from './workspaceComparisons'
import { registerVolumeProfileDefinition, upgradeVolumeProfileInputs, volumeProfileRuntime } from './volumeProfile'

const DIRECT_CHART_MOTION = { zoom: false, pan: false, autoscale: false } as const

function separateVolumePane(chart: Vela) {
  const pricePane = chart.panes.list().find(pane => pane.kind === 'price')
  const volume = chart.indicators().find(indicator => indicator.nativeType === 'volume')
  if (pricePane && volume && pricePane.indicators.some(indicator => indicator.id === volume.id)) {
    volume.moveTo({ newPane: { after: pricePane.id } })
  }
}

export function createWorkspaceChart(deps: {
  host: Ref<HTMLElement | undefined>
  controlsHost?: Ref<HTMLElement | undefined>
  theme: Readonly<Ref<'light' | 'dark'>>
  dirty: () => void
  viewportDirty?: () => void
  refreshQuotes: () => void
  log: (message: string) => void
  onError: (error: unknown) => void
  onQuote?: (symbol: string, quote: { price: number; observedAt: number }) => void
  onSymbolSearch?: (query: string) => void
}) {
  const viewportDirty = deps.viewportDirty ?? deps.dirty
  const workspace = shallowRef<VelaWorkspace>(), symbols = ref<ChartSymbol[]>([])
  const cursor = createWorkspaceCursor({ workspace, host: deps.host })
  const activeCell = ref('c1'), activeSymbolId = ref('binance:spot:BTCUSDT'), activeTimeframe = ref('60')
  const layout = ref('1'), historyDepth = ref(1000), snapshotRun = ref('')
  const closingChart = ref(false)
  const journal = createPaperJournal()
  const replay = createWorkspaceReplay({ workspace, symbols, journal, changed:deps.dirty, settled:async()=>{await Promise.all([...engines].map(engine=>engine.settled()))} })
  const comparisons = createWorkspaceComparisons({ workspace, symbols, replayTime: () => replay.active.value ? replay.actualTime() : undefined, dirty: deps.dirty, onError: deps.onError })
  const historyByCell = ref<Record<string, { loaded: number; state: string }>>({})
  const feedStatus = ref('connecting'), feedError = ref('')
  const sync = ref<Record<string, boolean>>({ viewport: false, crosshair: true, symbol: false, timeframe: false, drawings:false })
  const activeSymbol = computed(() => symbols.value.find(symbol => symbol.id === activeSymbolId.value))
  const backendPeriod = computed(() => timeframes[activeTimeframe.value] ?? activeTimeframe.value)
  const historyText = computed(() => {
    const history = historyByCell.value[activeCell.value]
    if (!history && feedStatus.value === 'error') return cw('incomplete')
    return history ? cw('historyBars', { count: formatNumber(history.loaded, 0) }) +
      (history.state === 'loading' ? ' · ' + cw('loading') : history.state === 'aborted' ? ' · ' + cw('incomplete') : '') : cw('loadingHistory')
  })
  const feedText = computed(() => replay.active.value ? cw('replay') : ({ connecting: cw('connecting'), live: cw('live'), polling: cw('polling'), delayed: cw('delayedQuotes'), offline: cw('offline'), error: cw('dataError') }[feedStatus.value] ?? feedStatus.value))
  const engines = new Set<OpenTradingPineEngine>(), configuredCharts = new WeakSet<Vela>()
  const cellTimeframes = new Map<string, () => void>()
  const cellHistories = new Map<string, ReturnType<typeof installChartHistory>>()
  let provider: OpenTradingProvider | undefined, snapshotChart: Vela | undefined
  const paper = createWorkspacePaper({ workspace, symbols, journal, symbolId: activeSymbolId, timeframe: backendPeriod,
    subscribe: (id, tf, onQuote) => provider!.subscribeQuotes(id, tf, onQuote), latestQuote: id => provider?.latestQuote(id) })
  let disposeDrawings: ReturnType<typeof installMarketDrawings> | undefined, disposeLocale: (() => void) | undefined, disposeToolbarIcons: (() => void) | undefined
  let disposeIndicatorHelp: (() => void) | undefined
  let indicatorPreferences: ReturnType<typeof installIndicatorPreferences> | undefined
  let disposeDrawingSettings: (() => void) | undefined
  let disposeDrawingUtilities: (() => void) | undefined
  let closeStyleMenu: (() => void) | undefined, disposeStyleMenu: (() => void) | undefined
  let disposed = false, paused = false, marketPaused = false, marketEpoch = 0
  const marketSelections = new Map<string, number>()
  let navigationDepth = 0, restoringMarkets = false
  type RangeRequest = { bars: number; preset: Parameters<Vela['setVisibleRangePreset']>[0] }
  function marketRequest(event: Event) {
    const request = event as CustomEvent<{ cellId: string; symbol?: string; timeframe?: string; range?: RangeRequest }>
    request.preventDefault()
    const { cellId, symbol, timeframe, range } = request.detail
    if (symbol !== undefined) void selectSymbol(fromVela(symbol), cellId)
    else if (timeframe !== undefined) void setPeriod(timeframe, cellId, range)
  }
  function marketSync(event: Event) {
    event.preventDefault()
    const chart = workspace.value
    if (!chart || disposed || navigationDepth || restoringMarkets) return
    const state = chart.sync.state()
    for (const key of Object.keys(sync.value)) if(key!=='drawings')sync.value[key] = !!state[key as 'symbol']
    const origin = navigationCell((event as CustomEvent<{ cellId: string }>).detail.cellId)
    if (!origin) return
    if (sync.value.symbol && chart.cells().some(cell => fromVela(cell.symbol) !== fromVela(origin.symbol)))
      void selectSymbol(fromVela(origin.symbol), origin.id)
    else if (sync.value.timeframe && chart.cells().some(cell => cell.timeframe !== origin.timeframe))
      void setPeriod(origin.timeframe, origin.id)
  }
  function symbolSearch(event: Event) {
    if (!deps.onSymbolSearch) return
    event.preventDefault()
    deps.onSymbolSearch((event as CustomEvent<{ query: string }>).detail.query)
  }
  function navigationCell(id?: string) { return id ? workspace.value?.cells().find(cell => cell.id === id) : workspace.value?.active }
  function linkedCells(origin: ChartCell, kind: 'symbol' | 'timeframe') {
    return workspace.value?.sync.state()[kind] ? workspace.value.cells() : [origin]
  }
  function assertPeriod(info: ChartSymbol | undefined, value: string) {
    const tf = timeframes[value] ?? value
    if (!info || !supportsTimeframe(info,tf)) throw new Error(cw('unsupportedTimeframe', { symbol: info ? symbolNameForError(info) : '', timeframe: tf }))
    return velaTimeframe(tf)
  }
  const symbolNameForError = (info: ChartSymbol) => String(info.metadata?.display_symbol ?? info.name)
  let preloadTimer: ReturnType<typeof setTimeout> | undefined, preloadAbort: AbortController | undefined, preloadKey = ''
  function cancelPreload() { clearTimeout(preloadTimer); preloadAbort?.abort(); preloadKey = '' }
  function preload(id: string, timeframe: string) {
    if (disposed || paused || !provider) return
    const key = `${id}:${timeframe}:${replay.active.value ? replay.now.value : 'live'}`
    if (key === preloadKey) return
    cancelPreload(); preloadKey = key
    const controller = preloadAbort = new AbortController()
    preloadTimer = setTimeout(() => {
      const request = replay.active.value && id === activeSymbolId.value
        ? replay.preloadTimeframe(timeframe, controller.signal) : provider!.preload(id, timeframe, controller.signal)
      void request.catch(() => {}).finally(() => { if (preloadAbort === controller) preloadKey = '' })
    }, 100)
  }
  function preloadSymbol(id: string) {
    const info = symbols.value.find(symbol => symbol.id === id)
    if (info && id !== activeSymbolId.value) preload(id, supportsTimeframe(info,backendPeriod.value) ? activeTimeframe.value : 'D')
  }
  function preloadPeriod(timeframe: string) {
    if (timeframe !== activeTimeframe.value) preload(activeSymbolId.value, timeframe)
  }
  let catalogRequest: Promise<void> | undefined
  const discoveredSymbols = new Map<string, ChartSymbol>()
  let catalogTimer: ReturnType<typeof setInterval> | undefined
  function startCatalogRefresh() {
    if (disposed || paused || !workspace.value || catalogTimer !== undefined) return
    const refresh = () => { void refreshCatalog().catch(() => {}) }
    catalogTimer = setInterval(refresh, 60_000)
    refresh()
  }
  function pause(keepLive = false) {
    closeStyleMenu?.()
    paused = true; clearInterval(catalogTimer); catalogTimer = undefined
    marketPaused = !keepLive
    comparisons.setPaused(true)
    setVolumeProfilePaused(true)
    cancelPreload(); provider?.setPaused(marketPaused)
  }
  function resume() {
    paused = false; marketPaused = false; provider?.setPaused(false)
    comparisons.setPaused(false)
    setVolumeProfilePaused(false)
    for (const history of cellHistories.values()) history.refresh()
    startCatalogRefresh()
  }
  function refreshCatalog() {
    if (disposed) return Promise.resolve()
    return catalogRequest ??= chartApi.symbols(undefined, { waitForRefresh: true }).then(catalog => {
      if (disposed) return
      symbols.value = [...new Map([...discoveredSymbols.values(), ...catalog].map(info => [info.id, info])).values()]
      if (provider) provider.catalog = symbols.value
    }).finally(() => { catalogRequest = undefined })
  }
  function registerSymbols(discovered: ChartSymbol[]) {
    if (disposed) return
    for (const info of discovered) discoveredSymbols.set(info.id, info)
    symbols.value = [...new Map([...symbols.value, ...discovered].map(info => [info.id, info])).values()]
    if (provider) provider.catalog = symbols.value
  }
  function initializationFailed() { feedStatus.value = 'error' }
  async function returnLive() {
    const chart = snapshotChart
    snapshotChart = undefined
    snapshotRun.value = ''
    if (chart) await chart.setMarket({ data: undefined })
  }
  function projectActive() {
    const cell = workspace.value?.active
    if (!cell) return
    activeCell.value = cell.id
    activeSymbolId.value = fromVela(cell.symbol)
    activeTimeframe.value = cell.timeframe
    historyDepth.value = cell.chart.market.bars ?? 1000
    layout.value = workspace.value!.getState().layout
    const status = provider?.statuses.get(JSON.stringify([activeSymbolId.value, timeframes[activeTimeframe.value] ?? activeTimeframe.value]))
    feedStatus.value = status?.status ?? 'connecting'
    feedError.value = status?.error ?? ''
  }
  function configureCells() {
    for (const cell of workspace.value?.cells() ?? []) {
      if (configuredCharts.has(cell.chart)) continue
      const profile = volumeProfileRuntime(cell.chart.data)
      profile.paused = paused
      profile.replayTime = replay.actualTime
      profile.timezone=()=>WorkspaceRenderer.forHost(cell.host)?.getConfig().timeScale.timezone??'Etc/UTC'
      profile.visibleRange = () => cell.chart.getVisibleRange()
      profile.sourceBars = () => WorkspaceRenderer.forHost(cell.host)?.sourceBars??[]
      profile.onError = deps.onError
      upgradeVolumeProfileInputs(cell.chart)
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
      // Vela's menu reset frames ALL loaded history. Reset this cell to the
      // same candle size as startup instead, while restoring automatic scaling.
      cell.resetView = () => {
        cell.chart.renderer.set('autoScale', true)
        WorkspaceRenderer.forHost(cell.host)?.frameRecentCandles()
      }
      // Pooled cells can carry animation settings from an older saved layout.
      cell.chart.renderer.applyConfig({ animations: DIRECT_CHART_MOTION })
      configuredCharts.add(cell.chart)
      separateVolumePane(cell.chart)
      // Volume may mount after the initial market load or be restored from a layout.
      cell.chart.on('indicator:added', () => { separateVolumePane(cell.chart); upgradeVolumeProfileInputs(cell.chart) })
      cell.chart.on('indicator:inputs', () => upgradeVolumeProfileInputs(cell.chart))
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
        enabled: () => !disposed && !paused,
        onLoading: loaded => { historyByCell.value[cell.id] = { loaded, state: 'loading' } },
        onDepth: depth => { if (activeCell.value === cell.id) historyDepth.value = depth; deps.dirty() },
        onError: deps.onError,
      })
      const offViewport = WorkspaceRenderer.forHost(cell.host)?.onHistoryViewport(history.refresh)
      cellHistories.set(cell.id, { refresh: history.refresh, dispose: () => { offViewport?.(); history.dispose() } })
    }
  }
  function setVolumeProfilePaused(value: boolean) {
    for (const cell of workspace.value?.cells() ?? []) {
      const runtime = volumeProfileRuntime(cell.chart.data)
      runtime.paused = value
      for (const activity of runtime.actions) activity()
    }
  }
  function applyChartTheme(preserveAppearance = false) {
    const chart = workspace.value
    if (!chart) return
    const appearances = preserveAppearance ? new Map<string,ChartConfig>(chart.cells().map(cell => [cell.id, cell.chart.renderer.getConfig() as ChartConfig] as const)) : undefined
    chart.setTheme(chartTheme(deps.theme.value))
    for (const cell of chart.cells()) {
      applyChartAppearance(cell.chart, deps.theme.value, appearances?.get(cell.id))
    }
  }
  async function setLayout(value: string) { const playing=replay.playing.value;await replay.quiesce();workspace.value?.setLayout(value);if(replay.active.value)await replay.reconcileLayout();applyChartTheme(true);projectActive();if(playing&&!replay.error.value)replay.play() }
  async function closeChart(id: string) {
    const current = workspace.value
    if (closingChart.value || !current || current.cells().length <= 1 || !current.cell(id)) return
    closingChart.value = true
    const playing = replay.playing.value
    try {
      await replay.quiesce()
      if (disposed || workspace.value !== current || !closeWorkspaceCell(current, id)) return
      if (replay.active.value) await replay.reconcileLayout()
      applyChartTheme(true); projectActive(); deps.dirty()
      if (playing && !replay.error.value) replay.play()
    } finally { closingChart.value = false }
  }
  function setSync(key: string, on: boolean) {
    const chart = workspace.value
    if (!chart) return
    if(key==='drawings'){sync.value.drawings=on;disposeDrawings?.synchronize();deps.dirty();return}
    try {
      if (on && key === 'timeframe') for (const cell of chart.cells())
        assertPeriod(symbols.value.find(info => info.id === fromVela(cell.symbol)), chart.active.timeframe)
      sync.value[key] = on; chart.sync.set(key as 'symbol', on)
      if (on && key === 'timeframe') void setPeriod(chart.active.timeframe)
      else if (on && key === 'symbol') void selectSymbol(fromVela(chart.active.symbol))
      deps.dirty()
    } catch (cause) { deps.onError(cause) }
  }
  async function setPeriod(timeframe: string, cellId?: string, range?: RangeRequest) {
    const origin = navigationCell(cellId)
    if (!origin || disposed) return
    let committing = false
    const wasPlaying=replay.playing.value
    try {
      // Validate the entire synchronization group before changing any chart.
      const cells = linkedCells(origin, 'timeframe')
      const value = assertPeriod(symbols.value.find(info => info.id === fromVela(origin.symbol)), timeframe)
      for (const cell of cells) assertPeriod(symbols.value.find(info => info.id === fromVela(cell.symbol)), value)
      if(isTickTimeframe(value)&&replay.active.value)throw Error(cw('tickReplayUnavailable'))
      if(isTickTimeframe(value)&&cells.some(cell=>{const style=cell.chart.renderer.get('priceStyle');return isPriceChart(style)&&style!=='range'}))throw Error(cw('tickChartTypeUnavailable'))
      if(replay.active.value)await replay.quiesce()
      navigationDepth++; committing = true
      marketEpoch++
      if (snapshotRun.value) await returnLive()
      await Promise.all(cells.map(async cell => {
        const epoch = (marketSelections.get(cell.id) ?? 0) + 1
        marketSelections.set(cell.id, epoch)
        if (replay.active.value && replay.cellId.value === cell.id) await replay.setTimeframe(value)
        else await cell.chart.setMarket({ timeframe: value, ...(range ? { bars: Math.max(range.bars, cell.chart.market.bars ?? 1000) } : {}) })
        if (!disposed && marketSelections.get(cell.id) === epoch && range) cell.chart.setVisibleRangePreset(range.preset)
      }))
      if(replay.active.value)await replay.reconcileLayout()
      if (!disposed) { projectActive(); deps.dirty() }
    } catch (cause) { if (!disposed) deps.onError(cause) }
    finally { if (committing) navigationDepth--;if(wasPlaying&&!replay.error.value)replay.play() }
  }
  async function selectSymbol(id: string, cellId?: string) {
    id = fromVela(id)
    const origin = navigationCell(cellId)
    if (!origin || disposed) return
    const epoch = (marketSelections.get(origin.id) ?? 0) + 1
    marketSelections.set(origin.id, epoch)
    marketEpoch++
    const current = () => !disposed && marketSelections.get(origin.id) === epoch && navigationCell(origin.id) === origin
    let info = symbols.value.find(symbol => symbol.id === id)
    let committing = false
    try {
      if (!info) {
        const catalog = await chartApi.symbols(id)
        if (!current()) return
        const found = catalog.find(symbol => symbol.id === id)
        if (!found) throw new Error(cw('symbolUnavailable', { symbol: id }))
        registerSymbols([found]); info = found
      }
      if (!current()) return
      const cells = linkedCells(origin, 'symbol'), replaying = replay.active.value && cells.some(cell => cell.id === replay.cellId.value)
      const date = replay.now.value, changed = cells.some(cell => fromVela(cell.symbol) !== id)
      if (!changed) return
      navigationDepth++; committing = true
      if (replaying) await replay.exit()
      if (!current()) return
      if (snapshotRun.value) await returnLive()
      const target = info
      await Promise.all(cells.map(async cell => {
        const value = supportsTimeframe(target,timeframes[cell.timeframe] ?? cell.timeframe)
          ? cell.timeframe : velaTimeframe(target.timeframes.includes('1d') ? '1d' : target.timeframes[0]!)
        await cell.chart.setMarket({ symbol: velaSymbol(id), timeframe: value, data: undefined })
        // A symbol pick must not overwrite the user's price style. A source
        // without OHLC is the only case that requires a closing-price line.
        if (current() && target.close_only) cell.setPriceStyle('line')
      }))
      if (!current()) return
      projectActive(); deps.refreshQuotes(); deps.dirty()
      if (replaying) await replay.start(date,false,{exact:true})
      else if(replay.active.value)await replay.reconcileLayout()
    } catch (cause) { if (current()) deps.onError(cause) }
    finally { if (committing) navigationDepth-- }
  }
  async function locateTrade({ time, run }: { time: number; run: PineRun }) {
    if (replay.active.value) await replay.exit()
    const cell = workspace.value?.active
    if (!cell || disposed) return
    await selectSymbol(run.request.symbol)
    await setPeriod(velaTimeframe(run.request.timeframe))
    const epoch = marketEpoch
    try {
      const first = run.recording === 'report' || run.provenance?.recording === 'report'
        ? { items: [], total: 0 } : await chartApi.records(run.id, 'bars', 0, 10000)
      const bars: OHLCV[] = [...first.items] as unknown as OHLCV[]
      for (let offset = bars.length; offset < first.total; offset += 10000) {
        if (disposed || epoch !== marketEpoch || workspace.value?.active !== cell) return
        bars.push(...(await chartApi.records(run.id, 'bars', offset, 10000)).items as unknown as OHLCV[])
      }
      const size = run.request.timeframe === '1M' ? 31 * 86400000 : periodDuration(run.request.timeframe)
      if (!bars.length) {
        const result = await chartApi.bars({ symbol: run.request.symbol, timeframe: run.request.timeframe,
          start: Math.max(run.request.start, time - size * 50), end: Math.min(run.request.end, time + size * 50), limit: 200 })
        bars.push(...result.bars)
      }
      if (!bars.length) throw new Error(cw('loadFailed'))
      if (disposed || epoch !== marketEpoch || workspace.value?.active !== cell) return
      await cell.chart.setMarket({ symbol: velaSymbol(run.request.symbol), timeframe: cell.timeframe, data: bars as unknown as OHLCV[] })
      if (disposed || epoch !== marketEpoch) return
      snapshotChart = cell.chart
      snapshotRun.value = run.id
      cell.chart.setVisibleRange({ from: time - size * 20, to: time + size * 20 })
      deps.log(cw('locatedTrade', { run: run.id.slice(0, 8), time: formatDate(time) }))
    } catch (error) { if (!disposed && epoch === marketEpoch) deps.onError(error) }
  }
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
      restoringMarkets = true
      try { workspace.value?.applyState(state) } finally { restoringMarkets = false }
      indicatorPreferences?.refresh()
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
  function initialize(catalog: ChartSymbol[]) {
    if (disposed || workspace.value || !deps.host.value) return
    registerReducedWorkspaceLayouts()
    disposeIndicatorHelp = installIndicatorHelp(deps.host.value, () => workspace.value)
    disposeDrawingSettings = installDrawingSettings(deps.host.value, () => workspace.value)
    symbols.value = catalog
    provider = new OpenTradingProvider((symbol, status, message, timeframe) => {
      if (!disposed && symbol === activeSymbolId.value && timeframe === (timeframes[activeTimeframe.value] ?? activeTimeframe.value)) { feedStatus.value = status; feedError.value = message ?? '' }
    }, info => registerSymbols([info]), deps.onQuote)
    provider.catalog = symbols.value
    provider.setPaused(marketPaused)
    const initial = catalog.find(info => info.id === activeSymbolId.value)
      ?? catalog.find(info => info.market === 'spot')
      ?? catalog.find(info => info.market === 'alpha' || info.market === 'web3') ?? catalog[0]
    if (!initial) throw new Error(cw('loadFailed'))
    const initialTimeframe = initial.timeframes.includes('1h') ? '60' : Object.keys(timeframes).find(key => initial.timeframes.includes(timeframes[key]!)) ?? 'D'
    const chart = new VelaWorkspace(deps.host.value, {
      layout: '1', symbol: velaSymbol(initial.id), timeframe: initialTimeframe, bars: 1000,
      live: true, theme: chartTheme(deps.theme.value), renderer: WorkspaceRenderer,
      // Pine labels and tables are 2D canvases. Keep compositing in 2D so a
      // pan doesn't upload a plot-sized texture for each layer on every frame.
      nativeBackend: 'canvas2d',
      volume: false, timezone: 'Asia/Shanghai', watermark: false,
      animations: { ...DIRECT_CHART_MOTION, scroll: false },
      layoutMode: 'desktop', persist: false, sync: { viewport: false, crosshair: true, symbol: false, timeframe: false },
      topbar: { left: ['style', 'undo-redo'], right: [] },
      drawings: workspaceDrawingOptions(),
      providers: { opentrading: () => provider! },
      engines: { pine: () => { const engine = new OpenTradingPineEngine(() => symbols.value, replay.actualTime); engines.add(engine); return engine } },
    })
    // Vela registers its built-ins when the first chart is constructed.
    // A multi-line average owns one history window and one shared time anchor.
    registerMovingAverageDefinitions()
    registerNativeIndicatorHistory()
    registerWorkspaceIndicatorDefinitions()
    registerVolumeProfileDefinition()
    registerWorkspaceDrawingDefaults()
    workspace.value = chart
    indicatorPreferences = installIndicatorPreferences(chart, { dirty: deps.dirty, onError: deps.onError, skip: cell => !!stableTemplateStudies(cell) })
    deps.host.value.addEventListener('opentrading:market-request', marketRequest)
    deps.host.value.addEventListener('opentrading:market-sync', marketSync)
    deps.host.value.addEventListener('opentrading:symbol-search', symbolSearch)
    if (initial.close_only) chart.context().setPriceStyle('line')
    configureCells()
    applyChartTheme()
    chart.on('cell:created', configureCells)
    chart.on('cell:destroyed', ({ id }) => {
      cellTimeframes.get(id)?.(); cellTimeframes.delete(id)
      cellHistories.get(id)?.dispose(); cellHistories.delete(id)
    })
    disposeDrawings = installMarketDrawings(chart, deps.dirty,()=>sync.value.drawings,viewportDirty)
    // Keep Vela's live controls and history bindings, inside the main header.
    const controlsHost = deps.controlsHost?.value
    const nativeBar = deps.host.value.querySelector<HTMLElement>('.vela-widget-topbar')
    if (controlsHost && nativeBar) controlsHost.appendChild(nativeBar)
    // Keep the clock and settings reachable while range/indicator shortcuts scroll.
    const bottomBar = deps.host.value.querySelector('.vela-widget-bottombar')
    const clock = bottomBar?.querySelector('.vela-bb-tz')
    if (bottomBar && clock) {
      const shortcuts = bottomBar.ownerDocument.createElement('div')
      shortcuts.className = 'cw-bottom-shortcuts'
      while (bottomBar.firstChild && bottomBar.firstChild !== clock) shortcuts.append(bottomBar.firstChild)
      bottomBar.prepend(shortcuts)
    }
    // The trigger lives in the scrolling header; its native menu stays in the
    // chart for theme and locale inheritance, but paints above both clip areas.
    const styleTrigger = nativeBar?.querySelector<HTMLButtonElement>('.vela-widget-style')
    const styleMenu = installChartStyleMenu(styleTrigger)
    closeStyleMenu = styleMenu?.close
    disposeStyleMenu = styleMenu?.dispose
    const chromeHosts = controlsHost ? [deps.host.value, controlsHost] : [deps.host.value]
    const locales = chromeHosts.map(host => localizeChart(host, () => symbols.value))
    const icons = chromeHosts.map(installDrawingToolbarIcons)
    disposeLocale = () => locales.forEach(dispose => dispose())
    disposeToolbarIcons = () => icons.forEach(dispose => dispose())
    disposeDrawingUtilities = installDrawingToolbarUtilities(deps.host.value, () => workspace.value, deps.dirty)
    cursor.initialize()
    chart.sync.set('drawings', false)
    chart.on('state:changed', () => { projectActive(); deps.dirty() })
    chart.on('cell:active', () => { marketEpoch++; projectActive() })
    chart.on('layout:changed', projectActive)
    chart.on('script:run', event => { if (event.first) for (const warning of event.warnings) deps.log(String(warning.message)) })
    projectActive()
    startCatalogRefresh()
    void paper.initialize()
  }
  const stopTheme = watch(deps.theme, () => applyChartTheme())
  function dispose() {
    comparisons.dispose()
    cursor.dispose()
    replay.dispose()
    paper.dispose()
    journal.dispose()
    disposed = true
    deps.host.value?.removeEventListener('opentrading:market-request', marketRequest)
    deps.host.value?.removeEventListener('opentrading:market-sync', marketSync)
    deps.host.value?.removeEventListener('opentrading:symbol-search', symbolSearch)
    marketEpoch++
    stopTheme()
    clearInterval(catalogTimer); catalogTimer = undefined
    cancelPreload()
    disposeStyleMenu?.(); disposeDrawingUtilities?.(); disposeDrawingSettings?.(); disposeIndicatorHelp?.(); disposeLocale?.(); disposeDrawings?.(); disposeToolbarIcons?.()
    for (const dispose of cellTimeframes.values()) dispose()
    cellTimeframes.clear()
    for (const history of cellHistories.values()) history.dispose()
    cellHistories.clear()
    workspace.value?.destroy()
    indicatorPreferences?.dispose()
    workspace.value = undefined
    provider?.destroy()
    for (const engine of engines) engine.terminate()
    engines.clear()
  }
  return { workspace, symbols, activeCell, activeSymbolId, activeTimeframe, activeSymbol, backendPeriod,
    layout, historyDepth, historyText, feedText, feedError, sync, snapshotRun, closingChart, closeChart,
    replay, paper, journal, cursor, comparisons, initializationFailed, selectSymbol, setPeriod, preloadPeriod, preloadSymbol, setLayout, setSync, returnLive, locateTrade, snapshot, restore, initialize, pause, resume, refreshCatalog, registerSymbols, dispose }
}
