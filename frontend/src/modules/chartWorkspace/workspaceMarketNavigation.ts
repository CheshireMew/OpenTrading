import { type Ref } from 'vue'
import { type VelaWorkspace, type ChartCell } from '@luxalgo/vela/workspace'
import { type Vela, type OHLCV } from '@luxalgo/vela'
import { type OpenTradingProvider } from './provider'
import { fromVela, velaSymbol, velaTimeframe, timeframes } from './marketIdentity'
import { periodDuration } from './replayModel'
import { supportsTimeframe, isTickTimeframe } from './intervals.mjs'
import { isPriceChart } from './priceChartTypes'
import { chartApi, type ChartSymbol, type PineRun } from './api'
import { cw, formatDate } from './locale'
import { type createWorkspaceReplay } from './workspaceReplay'

type MarketNavigation = {
  workspace: Ref<VelaWorkspace | undefined>
  symbols: Ref<ChartSymbol[]>
  sync: Ref<Record<string, boolean>>
  replay: ReturnType<typeof createWorkspaceReplay>
  activeSymbolId: Ref<string>
  activeTimeframe: Ref<string>
  backendPeriod: Readonly<Ref<string>>
  snapshotRun: Ref<string>
  readonly provider?: OpenTradingProvider
  readonly disposed: boolean
  readonly paused: boolean
  registerSymbols(symbols: ChartSymbol[]): void
  projectActive(): void
  dirty(): void
  refreshQuotes(): void
  log(message: string): void
  onError(error: unknown): void
  onSymbolSearch?(query: string): void
}

export function createMarketNavigation(deps: MarketNavigation) {
  const {workspace, symbols, sync, replay, snapshotRun, activeSymbolId, backendPeriod,
    activeTimeframe, registerSymbols, projectActive} = deps
  let snapshotChart: Vela | undefined, marketEpoch = 0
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
    if (!chart || deps.disposed || navigationDepth || restoringMarkets) return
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
    if (deps.disposed || deps.paused || !deps.provider) return
    const key = `${id}:${timeframe}:${replay.active.value ? replay.now.value : 'live'}`
    if (key === preloadKey) return
    cancelPreload(); preloadKey = key
    const controller = preloadAbort = new AbortController()
    preloadTimer = setTimeout(() => {
      const request = replay.active.value && id === activeSymbolId.value
        ? replay.preloadTimeframe(timeframe, controller.signal) : deps.provider!.preload(id, timeframe, controller.signal)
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
  async function returnLive() {
    const chart = snapshotChart
    snapshotChart = undefined
    snapshotRun.value = ''
    if (chart) await chart.setMarket({ data: undefined })
  }
  async function setPeriod(timeframe: string, cellId?: string, range?: RangeRequest) {
    const origin = navigationCell(cellId)
    if (!origin || deps.disposed) return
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
        if (!deps.disposed && marketSelections.get(cell.id) === epoch && range) cell.chart.setVisibleRangePreset(range.preset)
      }))
      if(replay.active.value)await replay.reconcileLayout()
      if (!deps.disposed) { projectActive(); deps.dirty() }
    } catch (cause) { if (!deps.disposed) deps.onError(cause) }
    finally { if (committing) navigationDepth--;if(wasPlaying&&!replay.error.value)replay.play() }
  }
  async function selectSymbol(id: string, cellId?: string) {
    id = fromVela(id)
    const origin = navigationCell(cellId)
    if (!origin || deps.disposed) return
    const epoch = (marketSelections.get(origin.id) ?? 0) + 1
    marketSelections.set(origin.id, epoch)
    marketEpoch++
    const current = () => !deps.disposed && marketSelections.get(origin.id) === epoch && navigationCell(origin.id) === origin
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
    if (!cell || deps.disposed) return
    await selectSymbol(run.request.symbol)
    await setPeriod(velaTimeframe(run.request.timeframe))
    const epoch = marketEpoch
    try {
      const first = run.recording === 'report' || run.provenance?.recording === 'report'
        ? { items: [], total: 0 } : await chartApi.records(run.id, 'bars', 0, 10000)
      const bars: OHLCV[] = [...first.items] as unknown as OHLCV[]
      for (let offset = bars.length; offset < first.total; offset += 10000) {
        if (deps.disposed || epoch !== marketEpoch || workspace.value?.active !== cell) return
        bars.push(...(await chartApi.records(run.id, 'bars', offset, 10000)).items as unknown as OHLCV[])
      }
      const size = run.request.timeframe === '1M' ? 31 * 86400000 : periodDuration(run.request.timeframe)
      if (!bars.length) {
        const result = await chartApi.bars({ symbol: run.request.symbol, timeframe: run.request.timeframe,
          start: Math.max(run.request.start, time - size * 50), end: Math.min(run.request.end, time + size * 50), limit: 200 })
        bars.push(...result.bars)
      }
      if (!bars.length) throw new Error(cw('loadFailed'))
      if (deps.disposed || epoch !== marketEpoch || workspace.value?.active !== cell) return
      await cell.chart.setMarket({ symbol: velaSymbol(run.request.symbol), timeframe: cell.timeframe, data: bars as unknown as OHLCV[] })
      if (deps.disposed || epoch !== marketEpoch) return
      snapshotChart = cell.chart
      snapshotRun.value = run.id
      cell.chart.setVisibleRange({ from: time - size * 20, to: time + size * 20 })
      deps.log(cw('locatedTrade', { run: run.id.slice(0, 8), time: formatDate(time) }))
    } catch (error) { if (!deps.disposed && epoch === marketEpoch) deps.onError(error) }
  }

  function applyMarkets(apply: () => void) {
    restoringMarkets = true
    try { apply() } finally { restoringMarkets = false }
  }
  function invalidate() { marketEpoch++ }
  function listen(host: HTMLElement) {
    host.addEventListener('opentrading:market-request', marketRequest)
    host.addEventListener('opentrading:market-sync', marketSync)
    host.addEventListener('opentrading:symbol-search', symbolSearch)
    return () => {
      host.removeEventListener('opentrading:market-request', marketRequest)
      host.removeEventListener('opentrading:market-sync', marketSync)
      host.removeEventListener('opentrading:symbol-search', symbolSearch)
      invalidate()
      cancelPreload()
    }
  }
  return { listen, invalidate, applyMarkets, assertPeriod, selectSymbol, setPeriod,
    preloadSymbol, preloadPeriod, cancelPreload, locateTrade, returnLive }
}
