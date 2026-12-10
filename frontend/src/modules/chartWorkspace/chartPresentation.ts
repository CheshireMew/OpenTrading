import { NativeRenderer, type ChartConfig, type OHLCV, type Vela, type VelaTheme, type VisibleRange } from '@luxalgo/vela'
import { registerRendererDefaults, registerRendererLayer } from '@luxalgo/vela/plugin'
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
import './closeOnlyHistory'
import './priceDeviationLayer'
import {FOOTPRINT_STATS} from './footprintChart'
import type {FootprintData} from './footprintEngine'
import {TPO_STATS} from './tpoChart'
import type {TpoData} from './tpoEngine'
import {installTpoInteraction} from './tpoInteraction'
import {type PriceChartStatus,type PriceTimeline} from './priceChartTypes'
import {cw,messageText} from './locale'

// The library permits a visible project link in place of its expanding logo.
registerRendererDefaults({ attribution: '<a class="cw-chart-attribution" href="https://luxalgo.com/vela" target="_blank" rel="noopener" style="font:12px/20px Arial,sans-serif;color:inherit;text-decoration:none">Vela</a>' })

export const CHART_FONT = 'Arial, "Microsoft YaHei", sans-serif'
export const TRADING_SETTINGS_SECTION = 'Paper trading'
// Match the reference TradingView density for both startup and reset views.
// Native bodies occupy about 85% of this pitch before physical-pixel alignment.
export const DEFAULT_CANDLE_SPACING = 6
export const MIN_CANDLE_SPACING = 2
export const MAX_CANDLE_SPACING = 40
const RIGHT_MARGIN_BARS = 6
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

const GRID_LAYER = 'opentrading-dense-grid'
const GRID_SPACING = 72
const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR
const TIME_STEPS = [1000, 5000, 15000, 30000, MINUTE, 5 * MINUTE, 15 * MINUTE,
  30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY,
  7 * DAY, 30 * DAY, 90 * DAY, 365 * DAY]

export function gridStep(span: number, target: number): number {
  const raw = span / Math.max(1, target)
  if (!Number.isFinite(raw) || raw <= 0) return 1
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  return [1, 2, 2.5, 5, 10].reduce((best, value) =>
    Math.abs(Math.log(value * magnitude / raw)) < Math.abs(Math.log(best * magnitude / raw)) ? value : best) * magnitude
}

export function readableCandleRange(bars: readonly OHLCV[], width: number, spacing = DEFAULT_CANDLE_SPACING) {
  if (bars.length < 2 || !Number.isFinite(width) || width <= 0) return null
  const count = Math.min(bars.length, Math.max(2, Math.floor(width / spacing) - RIGHT_MARGIN_BARS + 1))
  const last = bars[bars.length - 1].time
  const interval = last - bars[bars.length - 2].time
  if (interval <= 0) return null
  return { from: bars[bars.length - count].time, to: last + interval * RIGHT_MARGIN_BARS }
}

type GridSource = () => { config: ChartConfig; visible: boolean; onViewport: (range: VisibleRange) => void }
type WorkspaceViewport = { range: VisibleRange; rightOffset: number; setRightMargin: (bars: number) => void }
export type ManualPriceRange = { min: number; max: number }
export type WorkspacePriceScale = { range: ManualPriceRange | null; onlyPrice: boolean; restore: (range: ManualPriceRange | null) => void }

// Add coordinate-bound minor lines through Vela's public layer API. The native
// major grid, axis labels and every indicator keep their existing rendering path.
registerRendererLayer({
  id: GRID_LAYER,
  placement: 'below-data',
  create: () => {
    let canvas: HTMLCanvasElement, context: CanvasRenderingContext2D | null
    let zoneKey = '', offset = 0
    return {
      mount(element) { canvas = element; context = element.getContext('2d') },
      render({ coords, bounds, scale, data }) {
        if (!context || !canvas) return
        context.setTransform(1, 0, 0, 1, 0, 0)
        context.clearRect(0, 0, canvas.width, canvas.height)
        const source = typeof data === 'function' ? (data as GridSource)() : null
        if (!source || coords.barCount < 1) return
        // The native viewport event clips to loaded candles, and disappears
        // entirely when a fast pan leaves them offscreen. Keep the full range
        // available to history loading, including the empty space to the left.
        source.onViewport(coords.visibleTimeRange())
        if (!source.visible || bounds.height <= 0 || coords.barCount < 2) return
        const { config } = source, { from, to } = coords.visibleTimeRange()
        if (!(to > from)) return
        const midpoint = (from + to) / 2
        const nextZoneKey = `${config.timeScale.timezone}:${Math.floor(midpoint / DAY)}`
        if (nextZoneKey !== zoneKey) {
          zoneKey = nextZoneKey
          const part = new Intl.DateTimeFormat('en', { timeZone: config.timeScale.timezone,
            timeZoneName: 'longOffset' }).formatToParts(midpoint).find(item => item.type === 'timeZoneName')?.value
          const match = part?.match(/GMT([+-])(\d{1,2}):(\d{2})/)
          offset = match ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * HOUR + Number(match[3]) * MINUTE) : 0
        }
        context.save()
        context.scale(coords.dpr, coords.dpr)
        context.beginPath()
        context.rect(0, 0, coords.width, coords.height)
        context.clip()
        context.lineWidth = 1
        context.globalAlpha = 0.12
        const pixel = (value: number) => Math.round(value) + 0.5
        const target = (to - from) / Math.max(2, coords.width / GRID_SPACING)
        const timeStep = target > TIME_STEPS[TIME_STEPS.length - 1] ? gridStep(to - from, coords.width / GRID_SPACING)
          : TIME_STEPS.reduce((best, value) => Math.abs(Math.log(value / target)) < Math.abs(Math.log(best / target)) ? value : best)
        // Use the actual projected time spacing for both axes, then snap price
        // steps to readable values. The axes remain meaningful, not locked 1:1.
        const timeSpacing = Math.abs(coords.timeToX(midpoint + timeStep) - coords.timeToX(midpoint))
        const gridSpacing = Number.isFinite(timeSpacing) && timeSpacing > 0
          ? Math.max(48, Math.min(100, timeSpacing)) : GRID_SPACING
        if (config.grid.vertLines.visible) {
          context.strokeStyle = config.grid.vertLines.color
          context.beginPath()
          let lastX = -Infinity
          for (let t = Math.ceil((from + offset) / timeStep) * timeStep - offset, count = 0; t <= to && count < 256; t += timeStep, count++) {
            const x = pixel(coords.timeToX(t))
            if (x < 0 || x > coords.width || x - lastX < 32) continue
            context.moveTo(x, 0); context.lineTo(x, coords.height)
            lastX = x
          }
          context.stroke()
        }
        if (config.grid.horzLines.visible && scale.max > scale.min) {
          // Logarithmic coordinates use equal log steps; each line is still projected
          // through the chart's own transform, including an inverted price axis.
          const logarithmic = scale.log && scale.min > 0
          const lower = logarithmic ? Math.log10(scale.min) : scale.min
          const upper = logarithmic ? Math.log10(scale.max) : scale.max
          const step = gridStep(upper - lower, bounds.height / gridSpacing)
          context.strokeStyle = config.grid.horzLines.color
          context.beginPath()
          for (let value = Math.ceil(lower / step) * step, count = 0; value <= upper && count < 256; value += step, count++) {
            const price = logarithmic ? 10 ** value : value
            const y = pixel(coords.priceToY(price, scale, bounds))
            if (y < bounds.top || y > bounds.top + bounds.height) continue
            context.moveTo(0, y); context.lineTo(coords.width, y)
          }
          context.stroke()
        }
        context.restore()
      },
    }
  },
})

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
  private boundChart?:Vela
  private footprintSummary='none'
  private tpoSummary=false
  private disposeTpoInteraction?:()=>void
  readonly tpoSources=new Map<string,TpoData>()
  bindChartFeatures(chart: Vela) {
    this.boundChart=chart
    this.disposeFixedProfiles?.()
    this.disposeFixedProfiles = installFixedVolumeProfiles(chart, (key, data) => this.setNativeData(key, data))
    installIndicatorVisibility(chart)
    this.disposeDrawingVisibility?.()
    this.disposeDrawingVisibility = installDrawingVisibility(chart)
    this.disposeTpoInteraction?.()
    if(this.cursorSurface)this.disposeTpoInteraction=installTpoInteraction(chart,this.cursorSurface.plot,this.tpoSources)
    this.syncTpoSummary()
  }
  override setNativeData(type: string, data: unknown) {
    if(data&&typeof data==='object'&&(data as TpoData).kind==='tpo'){
      const source=data as TpoData
      if(source.active||source.id==='tpo')this.tpoSources.set(source.id,source);else this.tpoSources.delete(source.id)
      source.commit=settings=>{
        if(!this.boundChart)return
        if(source.id==='tpo')this.boundChart.renderer.applyConfig({chartTypes:{tpo:settings}})
        else{const handle=this.boundChart.indicators().find(handle=>handle.id===source.id);handle?.setInputs({...handle.inputValues(),...settings,splits:JSON.stringify(settings.splits),merges:JSON.stringify(settings.merges)} as any)}
      }
      if(source.resetEdits){source.resetEdits=false;queueMicrotask(()=>source.commit?.(source.settings))}
      this.showTpoStatus();this.syncTpoSummary()
    }
    if(type==='opentrading.raw-bars'){this.sourcePriceBars=data as OHLCV[];return}
    if(type==='opentrading.price-chart-status'){
      this.priceChartStatus=data as PriceChartStatus|null
      this.showPriceChartStatus()
      this.showTpoStatus()
    }
    if(type==='footprint'){this.footprintData=data as FootprintData|undefined;this.showFootprintStatus();this.showTpoStatus();this.syncFootprintSummary()}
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
  private priceChartNote?:HTMLDivElement
  private footprintNote?:HTMLDivElement
  private tpoNote?:HTMLDivElement
  footprintData?:FootprintData
  get tpoData(){return this.tpoSources.get('tpo')}
  private syncTpoSummary(){
    const next=this.readFeature('priceStyle')==='tpo'&&(this.tpoData?.settings.summary??this.tpoSummary)
    if(!this.boundChart||next===this.tpoSummary)return
    this.tpoSummary=next
    const existing=this.boundChart.indicators().find(indicator=>indicator.nativeType===TPO_STATS)
    if(next){if(!existing)this.boundChart.addNativeIndicator(TPO_STATS)}else existing?.remove()
  }
  private showTpoStatus(){
    if(!this.chartHost)return
    const sources=[...this.tpoSources.values()].filter(source=>source.active),data=sources.find(source=>source.status.error)??sources.find(source=>source.id==='tpo')??sources[0]
    if(!data){if(this.tpoNote)this.tpoNote.hidden=true;return}
    if(!this.tpoNote){this.tpoNote=document.createElement('div');this.tpoNote.className='cw-tpo-note';this.tpoNote.setAttribute('role','status');this.tpoNote.style.cssText='position:absolute;left:12px;bottom:32px;max-width:calc(100% - 100px);font:11px/1.5 Arial,"Microsoft YaHei",sans-serif;color:var(--text-secondary,#888);z-index:2';this.chartHost.append(this.tpoNote)}
    const status=data.status,text=status.error?/^tpo[A-Z]\w+$/.test(status.error)?cw(status.error):messageText(status.error):['TPO',status.sourceTimeframe,`${status.ticksPerRow} ${cw('tpoticksPerRow')}`,...(status.loading?[cw('loading')]:[]),...(status.partial?[cw('tpoPartial')]:[])].filter(Boolean).join(' · ')
    this.tpoNote.hidden=false;this.tpoNote.replaceChildren(document.createTextNode(text))
    this.tpoNote.style.bottom=this.footprintData?.active||this.priceChartStatus?'52px':'32px'
    if(status.error){const retry=document.createElement('button');retry.type='button';retry.textContent=cw('retry');retry.style.cssText='margin-left:8px;color:inherit;text-decoration:underline';retry.onclick=()=>data.retry();this.tpoNote.append(retry)}
  }
  private syncFootprintSummary(){
    const data=this.footprintData,style=this.readFeature('priceStyle')
    const next=style==='footprint'?(data?data.settings.summary==='table'?'table':'none':this.footprintSummary):'none'
    if(!this.boundChart||this.footprintSummary===next)return
    this.footprintSummary=next
    const existing=this.boundChart.indicators().find(indicator=>indicator.nativeType===FOOTPRINT_STATS)
    if(next==='table'){if(!existing)this.boundChart.addNativeIndicator(FOOTPRINT_STATS)}else existing?.remove()
  }
  private showFootprintStatus(){
    if(!this.chartHost)return
    const data=this.footprintData
    if(!data?.active){if(this.footprintNote)this.footprintNote.hidden=true;return}
    if(!this.footprintNote){this.footprintNote=document.createElement('div');this.footprintNote.className='cw-footprint-note';this.footprintNote.setAttribute('role','status');this.footprintNote.style.cssText='position:absolute;left:12px;bottom:32px;max-width:calc(100% - 100px);font:11px/1.5 Arial,"Microsoft YaHei",sans-serif;color:var(--text-secondary,#888);z-index:2';this.chartHost.append(this.footprintNote)}
    const {status}=data;this.footprintNote.hidden=false;this.footprintNote.replaceChildren()
    const text=status.error?/^footprint[A-Z]\w+$/.test(status.error)?cw(status.error):messageText(status.error):[cw(status.calculation==='ticks'?'footprintAggressorStatus':'footprintEstimatedStatus'),...status.sources.filter(source=>source!=='aggressor'),`${status.ticksPerRow} ${cw('footprintTicksPerRow')}`,...(status.loading?[cw('loading')]:[]),...(status.partial?[cw('footprintPartial')]:[]),...(status.sessionPartial?[cw('footprintSessionPartial')]:[])].join(' · ')
    this.footprintNote.append(document.createTextNode(text))
    if(status.error){const retry=document.createElement('button');retry.type='button';retry.textContent=cw('retry');retry.style.cssText='margin-left:8px;color:inherit;text-decoration:underline';retry.onclick=()=>data.retry();this.footprintNote.append(retry)}
  }
  priceChartStatus:PriceChartStatus|null=null
  private showPriceChartStatus(){
    if(!this.chartHost)return
    if(!this.priceChartStatus){if(this.priceChartNote)this.priceChartNote.hidden=true;return}
    if(!this.priceChartNote){this.priceChartNote=document.createElement('div');this.priceChartNote.className='cw-price-chart-note';this.priceChartNote.setAttribute('role','status');this.priceChartNote.style.cssText='position:absolute;left:12px;bottom:32px;max-width:calc(100% - 100px);font:11px/1.5 Arial,"Microsoft YaHei",sans-serif;color:var(--text-secondary,#888);pointer-events:none;z-index:2';this.chartHost.append(this.priceChartNote)}
    const status=this.priceChartStatus
    this.priceChartNote.hidden=false
    this.priceChartNote.dataset.error=String(!!status.error)
    this.priceChartNote.textContent=status.error?cw(status.error):cw('priceChartEstimate')+(status.estimatedPath?' · '+cw('priceChartOhlcPath'):'')+(status.repaints?' · '+cw('priceChartRepaints'):'')
  }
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
    this.setNativeData('opentrading.profile-autoscale',(_logical:unknown,priceOnly:boolean)=>{
      const range=this.viewportRange();if(!range)return null
      let min=Infinity,max=-Infinity
      for(const source of this.tpoSources.values()){
        if(!source.active||source.id==='tpo'&&this.readFeature('priceStyle')!=='tpo'||source.id!=='tpo'&&priceOnly)continue
        for(const profile of source.profiles)if(profile.to>range.from&&profile.from<=range.to){min=Math.min(min,profile.rows[0]?.price??profile.low);max=Math.max(max,profile.rows[profile.rows.length-1]?.upper??profile.high)}
      }
      return Number.isFinite(min)&&Number.isFinite(max)?{min,max}:null
    })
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
    this.boundChart=undefined
    this.disposeFixedProfiles?.()
    this.disposeDrawingVisibility?.()
    this.disposeTpoInteraction?.();this.tpoSources.clear()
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
