import { NativeRenderer, type ChartConfig, type OHLCV, type Vela, type VelaTheme, type VisibleRange } from '@luxalgo/vela'
import { registerRendererDefaults } from '@luxalgo/vela/plugin'
import { DARK_PALETTE, LIGHT_PALETTE } from '@/theme/palette.mjs'
import { PRICE_ALERT_LAYER, type PriceAlertLayerSource } from './priceAlertLayer'
import { localizeCanvasDates } from './canvasLocale'
import { REPLAY_ORDER_LAYER, type ReplayLayerSource } from './replayOrderLayer'
import { ACCOUNT_TRADE_LAYER, type AccountTradeLayerSource } from './accountTradeLayer'
import { INDICATOR_SELECTION_LAYER, installIndicatorInteraction, type IndicatorPicking } from './indicatorInteraction'
import { installMeasurementHover, type MeasurementPicking } from './measurementHover'
import { VOLUME_PROFILE_LAYER } from './volumeProfileLayer'
import { installFixedVolumeProfiles } from './fixedVolumeProfile'
import { installIndicatorVisibility } from './indicatorVisibility'
import { installDrawingVisibility } from './drawingVisibility'
import { installTpoInteraction } from './tpoInteraction'
import { type PriceTimeline } from './priceChartTypes'
import './closeOnlyHistory'
import './priceDeviationLayer'
import { ChartProfilePresentation } from './chartProfilePresentation'
import { GRID_LAYER, DEFAULT_CANDLE_SPACING, MIN_CANDLE_SPACING, MAX_CANDLE_SPACING, RIGHT_MARGIN_BARS, readableCandleRange } from './chartGrid'
export { DEFAULT_CANDLE_SPACING, MIN_CANDLE_SPACING, MAX_CANDLE_SPACING, gridStep, readableCandleRange } from './chartGrid'

// The library permits a visible project link in place of its expanding logo.
registerRendererDefaults({ attribution: '<a class="cw-chart-attribution" href="https://luxalgo.com/vela" target="_blank" rel="noopener" style="font:12px/20px Arial,sans-serif;color:inherit;text-decoration:none">Vela</a>' })

export const CHART_FONT = 'Arial, "Microsoft YaHei", sans-serif'
export const TRADING_SETTINGS_SECTION = 'Paper trading'
// Match the reference TradingView density for both startup and reset views.
// Native bodies occupy about 85% of this pitch before physical-pixel alignment.
const DARK_WORKSPACE_PALETTE = Object.freeze({ ...DARK_PALETTE, panel: '#0f0f0f', grid: '#171717' })
export const chartPalette = (mode: 'light' | 'dark') => mode === 'dark' ? DARK_WORKSPACE_PALETTE : LIGHT_PALETTE
export function chartTheme(mode: 'light' | 'dark'): VelaTheme {
  const colors = chartPalette(mode)
  return { background: colors.panel, textColor: colors.text, gridColor: colors.grid,
    borderColor: colors.border, upColor: colors.positive, downColor: colors.negative, fontFamily: CHART_FONT }
}
export function applyChartAppearance(chart: Vela, mode: 'light' | 'dark', saved?: ChartConfig) {
  const colors = chartPalette(mode)
  if (saved) {
    // Upgrade former default colors in saved layouts while retaining custom
    // colors, grid visibility, price scales and every other chart setting.
    const previous = mode === 'dark' ? DARK_PALETTE : LIGHT_PALETTE
    const gridLine = (line: ChartConfig['grid']['vertLines']) => ({
      ...line, color: line.color === previous.grid ? colors.grid : line.color,
    })
    chart.renderer.applyConfig({
      ...saved,
      layout: { ...saved.layout, background: saved.layout.background === previous.panel ? colors.panel : saved.layout.background },
      grid: { ...saved.grid, vertLines: gridLine(saved.grid.vertLines), horzLines: gridLine(saved.grid.horzLines) },
    })
    return
  }
  chart.renderer.applyConfig({
    layout: { background: colors.panel, textColor: colors.text, fontFamily: CHART_FONT, fontSize: 12 },
    grid: { vertLines: { color: colors.grid }, horzLines: { color: colors.grid } },
    priceScale: { borderColor: colors.border }, panes: { separatorColor: colors.borderStrong },
    candles: { upColor: colors.positive, downColor: colors.negative, wickUpColor: colors.positive, wickDownColor: colors.negative,
      borderUpColor: colors.positive, borderDownColor: colors.negative },
    bars: { upColor: colors.positive, downColor: colors.negative },
  })
}

type WorkspaceViewport = { range: VisibleRange; rightOffset: number; setRightMargin: (bars: number) => void }
export type ManualPriceRange = { min: number; max: number }
export type WorkspacePriceScale = { range: ManualPriceRange | null; onlyPrice: boolean; restore: (range: ManualPriceRange | null) => void }


export class WorkspaceRenderer extends NativeRenderer {
  private workspaceSettingsSections: Parameters<NativeRenderer['setSettingsSections']>[0] = []
  private tradingSettingsEnabled = false
  private candleSpacing = DEFAULT_CANDLE_SPACING
  get defaultCandleSpacing() { return this.candleSpacing }
  setDefaultCandleSpacing(value: unknown, reframe = true) {
    this.candleSpacing = typeof value === 'number' && Number.isFinite(value)
      ? Math.max(MIN_CANDLE_SPACING, Math.min(MAX_CANDLE_SPACING, Math.round(value * 2) / 2)) : DEFAULT_CANDLE_SPACING
    if (reframe) {
      this.frameRecentCandles()
      this.presentationChanged.forEach(listener => listener('defaultCandleSpacing'))
    }
  }
  override setSettingsSections(sections: Parameters<NativeRenderer['setSettingsSections']>[0]) {
    this.workspaceSettingsSections = sections
    const withSpacing: typeof sections = [...sections, {
      id: 'default-view', title: 'Default view', placement: 'symbol',
      rows: [{ kind: 'number-slider', id: 'candle-spacing', label: 'Default candle spacing (px)',
        min: MIN_CANDLE_SPACING, max: MAX_CANDLE_SPACING, step: 0.5,
        get: () => this.defaultCandleSpacing, set: value => this.setDefaultCandleSpacing(value),
        reset: () => this.setDefaultCandleSpacing(DEFAULT_CANDLE_SPACING) }],
    }]
    super.setSettingsSections(this.tradingSettingsEnabled ? [...withSpacing, {
      id: 'paper-trading', title: TRADING_SETTINGS_SECTION,
      rows: [{ kind: 'heading', label: '', id: 'account' }],
    }] : withSpacing)
  }
  enableTradingSettings() {
    if (this.tradingSettingsEnabled) return
    this.tradingSettingsEnabled = true
    this.setSettingsSections(this.workspaceSettingsSections)
  }
  private disposeFixedProfiles?: () => void
  private disposeDrawingVisibility?: () => void
  private readonly profiles = new ChartProfilePresentation(() => this.readFeature('priceStyle'))
  private disposeTpoInteraction?:()=>void
  get boundChart() { return this.profiles.chart }
  get tpoSources() { return this.profiles.tpoSources }
  bindChartFeatures(chart: Vela) {
    this.disposeFixedProfiles?.()
    this.disposeFixedProfiles = installFixedVolumeProfiles(chart, (key, data) => this.setNativeData(key, data))
    installIndicatorVisibility(chart)
    this.disposeDrawingVisibility?.()
    this.disposeDrawingVisibility = installDrawingVisibility(chart)
    this.disposeTpoInteraction?.()
    if(this.cursorSurface)this.disposeTpoInteraction=installTpoInteraction(chart,this.cursorSurface.plot,this.tpoSources)
    this.profiles.bind(chart)
  }
  override setNativeData(type: string, data: unknown) {
    if(type==='opentrading.raw-bars'){this.sourcePriceBars=data as OHLCV[];return}
    this.profiles.update(type, data)
    if (type === 'vpvr') {
      super.setNativeData('vpvr', null)
      super.setNativeData(VOLUME_PROFILE_LAYER, data)
    } else super.setNativeData(type, data)
    if (type === PRICE_ALERT_LAYER || type === REPLAY_ORDER_LAYER || type === ACCOUNT_TRADE_LAYER)
      this.presentationChanged?.forEach(listener => listener(type))
  }
  private static mounted = new Set<WorkspaceRenderer>()
  static forHost(host: HTMLElement) {
    return [...this.mounted].find(renderer => renderer.chartHost && host.contains(renderer.chartHost))
  }
  readonly priceAlerts: PriceAlertLayerSource = { alerts: [] }
  readonly replayOrders: ReplayLayerSource = { lines: [] }
  readonly accountTrades: AccountTradeLayerSource = { trades: [], bars: () => this.sourcePriceBars.length ? this.sourcePriceBars : this.priceBars,
    background: () => String(this.getConfig().layout.background) }
  setAccountTrades(trades: AccountTradeLayerSource['trades']) {
    if (this.accountTrades.trades === trades || !this.accountTrades.trades.length && !trades.length) return
    this.accountTrades.trades = trades
    this.setNativeData(ACCOUNT_TRADE_LAYER, this.accountTrades)
  }
  setReplayOrders(source: Pick<ReplayLayerSource, 'lines' | 'geometry' | 'markers'>) {
    Object.assign(this.replayOrders, { markers: [], ...source })
    this.setNativeData(REPLAY_ORDER_LAYER, this.replayOrders)
  }
  setPriceAlerts(alerts: PriceAlertLayerSource['alerts']) {
    this.priceAlerts.alerts = alerts
    this.setNativeData(PRICE_ALERT_LAYER, this.priceAlerts)
  }
  priceAtClient(x: number, y: number, clamp = false) { return this.priceAlerts.pointAt?.(x, y, clamp) }
  get latestPrice() { return this.priceBars[this.priceBars.length - 1]?.close }
  get barsSnapshot() { return this.priceBars.slice() }
  private chartHost?: HTMLElement
  get footprintData() { return this.profiles.footprintData }
  get tpoData() { return this.profiles.tpoData }
  get priceChartStatus() { return this.profiles.priceChartStatus }
  private priceBars: OHLCV[] = []
  private sourcePriceBars: OHLCV[] = []
  get sourceBars():readonly OHLCV[]{return this.sourcePriceBars}
  get drawingBars(): readonly OHLCV[] { return this.priceBars }
  private framed = false
  private disposeLocale?: () => void
  private disposeIndicatorInteraction?: () => void
  private disposeMeasurementHover?: () => void
  private historyViewport?: (range: VisibleRange) => void
  private beforeSetBars?: () => void
  private readonly priceScaleChanged = new Set<() => void>()
  private readonly presentationChanged = new Set<(feature: string) => void>()
  private priceScaleKey = 'false:true:auto'
  private paintedPresentationKey = ''
  cursorSurface?: { plot: HTMLElement; canvas: HTMLCanvasElement }
  get hasReadableViewport() { return this.framed }
  visibleCandleRange() { return this.readFeature('opentrading.visibleCandleRange') as VisibleRange | null }
  viewportRange() { return (this.readFeature('opentrading.viewport') as WorkspaceViewport | null)?.range ?? null }
  priceScaleRange() { return (this.readFeature('opentrading.priceScale') as WorkspacePriceScale | undefined)?.range ?? null }
  onBeforeSetBars(listener: () => void) { this.beforeSetBars = listener }
  restorePriceScale(range: ManualPriceRange | null) {
    (this.readFeature('opentrading.priceScale') as WorkspacePriceScale | undefined)?.restore(range)
  }

  onPriceScaleChange(listener: () => void) {
    this.priceScaleChanged.add(listener)
    return () => { this.priceScaleChanged.delete(listener) }
  }

  onPresentationChange(listener: (feature: string) => void) {
    this.presentationChanged.add(listener)
    return () => { this.presentationChanged.delete(listener) }
  }

  override applyFeature(key: string, value: unknown) {
    super.applyFeature(key, value)
    this.presentationChanged?.forEach(listener => listener(key))
  }

  restoreViewport(range: VisibleRange, followLatest = false) {
    this.setVisibleRange(range)
    const viewport = this.readFeature('opentrading.viewport') as WorkspaceViewport | null
    // Older snapshots clipped the right edge to the last candle's center.
    // Legacy snapshots also saved live views as absolute timestamps. Move a
    // live restore to the newest candle while retaining its saved zoom.
    if (viewport && (followLatest || viewport.rightOffset >= 0 && viewport.rightOffset < 0.5)) viewport.setRightMargin(RIGHT_MARGIN_BARS)
  }

  onHistoryViewport(listener: (range: VisibleRange) => void) {
    this.historyViewport = listener
    return () => { if (this.historyViewport === listener) this.historyViewport = undefined }
  }

  bindIndicatorInteraction(deps: { enabled: () => boolean; activate: () => void }) {
    this.disposeIndicatorInteraction?.()
    const picking = this.readFeature('opentrading.indicatorPicking') as IndicatorPicking | undefined
    if (!picking || !this.cursorSurface) return
    this.setNativeData(INDICATOR_SELECTION_LAYER, picking)
    this.disposeIndicatorInteraction = installIndicatorInteraction(this.cursorSurface.plot, picking, {
      ...deps, settings: id => this.openIndicatorSettings(id),
      repaint: () => this.setNativeData(INDICATOR_SELECTION_LAYER, picking),
    })
  }

  override mount(container: HTMLElement, theme: VelaTheme) {
    this.chartHost = container
    this.profiles.mount(container)
    super.mount(container, theme)
    // Vela 0.7 paints the crosshair and axis chips on the final plot canvas.
    // Keep this DOM bridge here beside the renderer integration, rather than
    // changing the user's saved crosshair colors or width for cursor modes.
    const canvases = container.querySelectorAll('canvas'), canvas = canvases[canvases.length - 1]
    if (canvas?.parentElement) this.cursorSurface = { plot: canvas.parentElement, canvas }
    const measurementPicking = this.readFeature('opentrading.measurementHover') as MeasurementPicking | undefined
    if (this.cursorSurface && measurementPicking) this.disposeMeasurementHover = installMeasurementHover(this.cursorSurface.plot, measurementPicking)
    this.disposeLocale = localizeCanvasDates(container, () => this.applyConfig({}))
    WorkspaceRenderer.mounted.add(this)
    this.priceAlerts.host = container
    this.replayOrders.host = container
    this.setNativeData('opentrading-price-charts',()=>this.readFeature('opentrading.priceBarColors'))
    this.setNativeData('opentrading.profile-autoscale', (_logical: unknown, priceOnly: boolean) =>
      this.profiles.range(this.viewportRange(), priceOnly))
    this.setNativeData(REPLAY_ORDER_LAYER, this.replayOrders)
    this.setNativeData(PRICE_ALERT_LAYER, this.priceAlerts)
    this.setNativeData(ACCOUNT_TRADE_LAYER, this.accountTrades)
    this.setNativeData(GRID_LAYER, () => ({ config: this.getConfig(), visible: this.readFeature('gridlines') !== false,
      onViewport: (range: VisibleRange) => {
        this.historyViewport?.(range)
        // Vela emits viewport changes for time-pan/zoom only. Observe the
        // painted manual price window too so an axis-only edit is autosaved.
        const state = this.readFeature('opentrading.priceScale') as WorkspacePriceScale | undefined
        const price = state?.range, key = `${Boolean(this.readFeature('invertScale'))}:${state?.onlyPrice !== false}:${price ? `${price.min}:${price.max}` : 'auto'}`
        if (key !== this.priceScaleKey) {
          this.priceScaleKey = key
          for (const listener of this.priceScaleChanged) listener()
        }
        // Toolbar drawing switches and native axis gestures bypass applyConfig/applyFeature.
        const display = this.readFeature('opentrading.drawingDisplay') as { hidden: boolean; locked: boolean } | null
        const panes = this.readFeature('paneScales') as { id: string; mode: string; log: boolean; invert: boolean; auto: boolean; height: number }[]
        const totalHeight = panes.reduce((sum, pane) => sum + pane.height, 0) || 1
        const presentationKey = JSON.stringify([display?.hidden, display?.locked,
          panes.map(({ id, mode, log, invert, auto, height }) => [id, mode, log, invert, auto, Math.round(height / totalHeight * 1000000)])])
        if (presentationKey !== this.paintedPresentationKey) {
          this.paintedPresentationKey = presentationKey
          for (const listener of this.presentationChanged) listener('paneScales')
        }
      } }))
  }

  override setBars(bars: OHLCV[], options?: { preserveView?: boolean }) {
    this.beforeSetBars?.()
    const priceScale = this.beforeSetBars ? this.priceScaleRange() : null
    super.setBars(bars, options)
    this.priceBars = bars.slice()
    if (!this.framed) this.frameRecentCandles()
    // Replacing period data reframes the time axis and clears manual scales
    // inside Vela. Restore the user's price window before the next paint.
    if (priceScale) this.restorePriceScale(priceScale)
  }

  override updateBar(bar: OHLCV) {
    super.updateBar(bar)
    const last = this.priceBars[this.priceBars.length - 1]
    if (!last || bar.time > last.time) this.priceBars.push(bar)
    else if (bar.time === last.time) this.priceBars[this.priceBars.length - 1] = bar
  }

  override destroy() {
    this.profiles.dispose()
    this.disposeFixedProfiles?.()
    this.disposeDrawingVisibility?.()
    this.disposeTpoInteraction?.()
    this.historyViewport = undefined
    this.beforeSetBars = undefined
    this.priceScaleChanged.clear()
    this.presentationChanged.clear()
    this.disposeIndicatorInteraction?.()
    this.disposeLocale?.()
    this.disposeMeasurementHover?.()
    WorkspaceRenderer.mounted.delete(this)
    super.destroy()
  }

  frameRecentCandles() {
    if (!this.chartHost) return
    const style = getComputedStyle(this.chartHost)
    const width = this.chartHost.clientWidth - (parseFloat(style.getPropertyValue('--vela-toolbar-gutter')) || 0)
      - (parseFloat(style.getPropertyValue('--vela-scale-gutter')) || 0)
    if (width <= 0) return
    const timeline = this.readFeature('opentrading.priceTimeline') as PriceTimeline | undefined
    if (timeline && this.priceBars.length) {
      // Apply the requested pixel pitch directly, including on narrow split
      // charts and keyed timelines, rather than rounding to whole candle counts.
      timeline.restore({ barSpacing: this.defaultCandleSpacing, rightOffset: RIGHT_MARGIN_BARS })
      this.framed = true
      return
    }
    const range = readableCandleRange(this.priceBars, width, this.defaultCandleSpacing)
    if (!range) return
    this.framed = true
    this.setVisibleRange(range)
  }
}
