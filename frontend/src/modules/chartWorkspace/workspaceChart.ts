import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import { VelaWorkspace } from '@luxalgo/vela/workspace'
import type { ChartConfig } from '@luxalgo/vela'
import { applyChartAppearance, chartTheme, WorkspaceRenderer } from './chartPresentation'
import { OpenTradingPineEngine } from './pineEngine'
import { OpenTradingProvider, fromVela, velaSymbol, timeframes } from './provider'
import { stableTemplateStudies } from './indicatorTemplates'
import { installIndicatorPreferences } from './indicatorPreferences'
import { closeWorkspaceCell, registerReducedWorkspaceLayouts } from './workspaceCellClosing'
import { chartApi, type ChartSymbol } from './api'
import { installMarketDrawings } from './persistence'
import { localizeChart } from './localize'
import { cw, formatNumber } from './locale'
import { installDrawingToolbarIcons } from './drawingToolbarIcons'
import { createWorkspaceReplay } from './workspaceReplay'
import { createWorkspacePaper } from './workspacePaper'
import { createPaperJournal } from './paperJournal'
import { createWorkspaceCursor } from './workspaceCursor'
import { registerWorkspaceIndicatorDefinitions } from './workspaceIndicatorDefinitions'
import { registerMovingAverageDefinitions } from './movingAverages'
import { registerNativeIndicatorHistory } from './nativeIndicatorHistory.mjs'
import { installIndicatorHelp } from './indicatorHelp'
import { installChartStyleMenu } from './chartStyleMenu'
import { registerWorkspaceDrawingDefaults } from './drawingDefaults'
import { workspaceDrawingOptions } from './drawingToolCatalog'
import { installDrawingSettings } from './drawingSettings'
import { installDrawingToolbarUtilities } from './drawingToolbarUtilities'
import { createWorkspaceComparisons } from './workspaceComparisons'
import { registerVolumeProfileDefinition, volumeProfileRuntime } from './volumeProfile'
import { createMarketNavigation } from './workspaceMarketNavigation'
import { createChartCells, DIRECT_CHART_MOTION } from './workspaceChartCells'
import { createWorkspaceState } from './workspaceState'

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
  const engines = new Set<OpenTradingPineEngine>()
  let provider: OpenTradingProvider | undefined
  const paper = createWorkspacePaper({ workspace, symbols, journal, symbolId: activeSymbolId, timeframe: backendPeriod,
    subscribe: (id, tf, onQuote) => provider!.subscribeQuotes(id, tf, onQuote), latestQuote: id => provider?.latestQuote(id) })
  let disposeDrawings: ReturnType<typeof installMarketDrawings> | undefined, disposeLocale: (() => void) | undefined, disposeToolbarIcons: (() => void) | undefined
  let disposeIndicatorHelp: (() => void) | undefined
  let indicatorPreferences: ReturnType<typeof installIndicatorPreferences> | undefined
  let disposeDrawingSettings: (() => void) | undefined
  let disposeDrawingUtilities: (() => void) | undefined
  let closeStyleMenu: (() => void) | undefined, disposeStyleMenu: (() => void) | undefined
  let disposed = false, paused = false, marketPaused = false
  let stopNavigation: (() => void) | undefined
  const navigation = createMarketNavigation({
    workspace, symbols, sync, replay, snapshotRun, activeSymbolId, activeTimeframe, backendPeriod,
    projectActive, registerSymbols, dirty: deps.dirty, refreshQuotes: deps.refreshQuotes,
    log: deps.log, onError: deps.onError, onSymbolSearch: deps.onSymbolSearch,
    get disposed() { return disposed }, get paused() { return paused }, get provider() { return provider },
  })
  const { assertPeriod, selectSymbol, setPeriod, preloadSymbol, preloadPeriod, cancelPreload, returnLive, locateTrade } = navigation
  const cells = createChartCells({
    workspace, symbols, replay, cursor, setPeriod, activeCell, historyDepth, historyByCell,
    viewportDirty, dirty: deps.dirty, onError: deps.onError,
    get paused() { return paused }, get disposed() { return disposed },
  })
  const { configureCells } = cells
  const { snapshot, restore } = createWorkspaceState({
    workspace, sync, replay, applyChartTheme, projectActive, onError: deps.onError,
    applyMarkets: navigation.applyMarkets, refreshIndicators: () => indicatorPreferences?.refresh(),
  })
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
    cells.refresh()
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
    stopNavigation = navigation.listen(deps.host.value)
    if (initial.close_only) chart.context().setPriceStyle('line')
    configureCells()
    applyChartTheme()
    chart.on('cell:created', configureCells)
    chart.on('cell:destroyed', cells.release)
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
    chart.on('cell:active', () => { navigation.invalidate(); projectActive() })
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
    stopNavigation?.()
    cells.dispose()
    stopTheme()
    clearInterval(catalogTimer); catalogTimer = undefined
    cancelPreload()
    disposeStyleMenu?.(); disposeDrawingUtilities?.(); disposeDrawingSettings?.(); disposeIndicatorHelp?.(); disposeLocale?.(); disposeDrawings?.(); disposeToolbarIcons?.()
    workspace.value?.destroy()
    indicatorPreferences?.dispose()
    workspace.value = undefined
    provider?.destroy()
    for (const engine of engines) engine.terminate()
    engines.clear()
  }
  return { workspace, symbols, activeCell, activeSymbolId, activeTimeframe, activeSymbol, backendPeriod,
    layout, historyDepth, historyText, feedText, feedError, feedStatus, seriesStatus: (symbol: string, tf: string) => provider?.statuses.get(JSON.stringify([symbol, tf])), sync, snapshotRun, closingChart, closeChart,
    replay, paper, journal, cursor, comparisons, initializationFailed, selectSymbol, setPeriod, preloadPeriod, preloadSymbol, setLayout, setSync, returnLive, locateTrade, snapshot, restore, initialize, pause, resume, refreshCatalog, registerSymbols, dispose }
}
