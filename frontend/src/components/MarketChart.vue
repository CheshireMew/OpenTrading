<template>
  <section class="market-chart" :aria-label="title || symbol" :aria-busy="loading">
    <header v-if="$slots.title" class="market-chart-title"><slot name="title" /></header>
    <div ref="host" class="market-chart-host cw-chart" tabindex="0" :aria-label="t('chartControls.navigation')" @keydown="contextKey" />
    <div v-if="error" role="alert" class="market-chart-message market-chart-error">
      <span>{{ error }}</span><button type="button" @click="retry">{{ t('common.retry') }}</button>
    </div>
    <p v-else-if="loading" role="status" class="market-chart-message">{{ t('common.loading') }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { VelaWorkspace } from '@luxalgo/vela/workspace'
import type { ChartConfig, OHLCV, VisibleRange } from '@luxalgo/vela'
import { readPreferences, writePreferences } from '@/composables/rememberPreferences'
import { isRecord } from '@/utils/typeGuards'
import { useTheme } from '@/composables/useTheme'
import { applyChartAppearance, chartTheme, WorkspaceRenderer } from '@/modules/chartWorkspace/chartPresentation'
import { bindWorkspaceRenderer } from '@/modules/chartWorkspace/persistence'
import { OpenTradingProvider, velaSymbol, velaTimeframe } from '@/modules/chartWorkspace/provider'
import { registerWorkspaceIndicatorDefinitions } from '@/modules/chartWorkspace/workspaceIndicatorDefinitions'
import { registerMovingAverageDefinitions } from '@/modules/chartWorkspace/movingAverages'
import { registerWorkspaceDrawingDefaults } from '@/modules/chartWorkspace/drawingDefaults'
import { installDrawingToolbarIcons } from '@/modules/chartWorkspace/drawingToolbarIcons'
import { workspaceDrawingOptions } from '@/modules/chartWorkspace/drawingToolCatalog'
import { installDrawingSettings } from '@/modules/chartWorkspace/drawingSettings'
import { installDrawingToolbarUtilities } from '@/modules/chartWorkspace/drawingToolbarUtilities'
import { installIndicatorHelp } from '@/modules/chartWorkspace/indicatorHelp'
import { localizeChart } from '@/modules/chartWorkspace/localize'
import { installChartHistory } from '@/modules/chartWorkspace/chartHistory'
import { installChartStyleMenu } from '@/modules/chartWorkspace/chartStyleMenu'

// Live charts use the same provider and renderer as the main workspace. Offline
// comparisons supply epoch-ms OHLCV once per calculation, without a second feed.
const props = withDefaults(defineProps<{
  symbol: string; timeframe: string; title?: string; data?: OHLCV[]; volume?: boolean
}>(), { volume: true })
const emit = defineEmits<{ ready: []; 'range-change': [range: VisibleRange] }>()
const { t } = useI18n(), { theme } = useTheme()
const host = ref<HTMLElement>(), workspace = shallowRef<VelaWorkspace>()
const chart = computed(() => workspace.value?.active.chart)
const loading = ref(true), error = ref('')
let provider: OpenTradingProvider | undefined
let locale: ReturnType<typeof localizeChart> | undefined
let history: ReturnType<typeof installChartHistory> | undefined
let observer: ResizeObserver | undefined, frame = 0, generation = 0
let active = true, visible = false, disposed = false, resizing = false
let rememberedRange: VisibleRange | null = null, changingRange = false
let width = 0, height = 0
let settingsKey = '', restoringPreferences = false
const preferenceKey = () => `market-chart:${props.data === undefined ? 'live' : 'offline'}:${props.symbol}`
function savePreferences() {
  if (!workspace.value || !settingsKey || loading.value || restoringPreferences) return
  writePreferences(settingsKey, { state: workspace.value.getState() })
}
function restorePreferences() {
  const current = workspace.value
  if (!current) return
  const state = readPreferences(settingsKey).state, initial = current.getState()
  if (!isRecord(state) || state.version !== initial.version || !Array.isArray(state.charts) || !isRecord(state.charts[0])) return
  restoringPreferences = true
  try {
    // The parent owns the market and calculation timeframe; restore its chart
    // settings without navigating to the market recorded by an older visit.
    current.applyState({ ...initial, ...state, charts: [{ ...state.charts[0], id: current.active.id,
      symbol: currentSymbol(), timeframe: velaTimeframe(props.timeframe) }] })
    const appearance = current.active.chart.renderer.getConfig() as ChartConfig
    current.setTheme(chartTheme(theme.value))
    applyChartAppearance(current.active.chart, theme.value, appearance)
  } finally { restoringPreferences = false }
}
const disposers: Array<() => void> = []
const isVisible = () => active && visible && !document.hidden && !disposed
const currentSymbol = () => props.data === undefined ? velaSymbol(props.symbol) : props.symbol
function activity() { provider?.setPaused(!isVisible()); if (isVisible()) history?.refresh() }
function resize() {
  if (!host.value || !workspace.value) return
  const nextWidth = host.value.clientWidth, nextHeight = host.value.clientHeight
  visible = nextWidth > 0 && nextHeight > 0
  activity()
  if (!visible || nextWidth === width && nextHeight === height) return
  width = nextWidth; height = nextHeight; resizing = true
  if (frame) cancelAnimationFrame(frame)
  workspace.value.resize()
  if (rememberedRange) chart.value?.setVisibleRange(rememberedRange)
  frame = requestAnimationFrame(() => {
    frame = 0
    if (rememberedRange && !disposed) chart.value?.setVisibleRange(rememberedRange)
    resizing = false
  })
}
function setVisibleRange(range: VisibleRange) {
  if (!Number.isFinite(range.from) || !Number.isFinite(range.to) || range.to <= range.from) return
  rememberedRange = { ...range }; changingRange = true
  try { chart.value?.setVisibleRange(range) } finally { changingRange = false }
}
function separateVolume() {
  const current = chart.value, volume = current?.indicators().find(handle => handle.nativeType === 'volume')
  const price = current?.panes.list().find(pane => pane.kind === 'price')
  if (volume && price?.indicators.some(handle => handle.id === volume.id)) volume.moveTo({ newPane: { after: price.id } })
}
async function switchMarket() {
  const current = chart.value, request = ++generation
  if (!current || disposed) return
  savePreferences(); settingsKey = preferenceKey()
  error.value = ''; loading.value = true; rememberedRange = null
  try {
    await current.setMarket({ symbol: currentSymbol(), timeframe: velaTimeframe(props.timeframe), data: props.data, bars: 1000 })
    if (!disposed && request === generation) {
      restorePreferences()
      rememberedRange = null
      const cell = workspace.value?.active
      if (cell && props.data === undefined) WorkspaceRenderer.forHost(cell.host)?.frameRecentCandles()
      locale?.refresh()
      loading.value = false; resize(); emit('ready')
    }
  } catch (cause) { if (!disposed && request === generation) { loading.value = false; error.value = String(cause) } }
}
function retry() { provider?.refresh(props.symbol, props.timeframe); void switchMarket() }
function contextKey(event: KeyboardEvent) {
  if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
  const cell = workspace.value?.active, surface = cell && WorkspaceRenderer.forHost(cell.host)?.cursorSurface?.canvas
  if (!surface) return
  event.preventDefault()
  const rect = surface.getBoundingClientRect()
  surface.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2,
    clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }))
}
onMounted(async () => {
  if (!host.value) return
  provider = new OpenTradingProvider((id, status, message) => {
    if (disposed || id !== props.symbol) return
    if (status === 'error') error.value = message || t('binanceMarket.chartLoadFailed')
    else if (status === 'live' || status === 'polling') error.value = ''
  })
  visible = host.value.clientWidth > 0 && host.value.clientHeight > 0
  activity()
  workspace.value = new VelaWorkspace(host.value, {
    layout: false, symbol: currentSymbol(), timeframe: velaTimeframe(props.timeframe),
    ...(props.data === undefined ? {} : { data: props.data }), bars: 1000,
    live: props.data === undefined, theme: chartTheme(theme.value), renderer: WorkspaceRenderer,
    timezone: 'Asia/Shanghai', volume: props.volume, watermark: false,
    animations: { zoom: false, pan: false, autoscale: false, scroll: false },
    layoutMode: 'desktop', persist: false, autofocus: false, bottombar: false,
    topbar: { left: ['style', 'indicators', 'undo-redo'], right: [] },
    drawings: workspaceDrawingOptions(),
    ...(props.data === undefined ? { providers: { opentrading: () => provider! } } : {}),
  })
  registerWorkspaceIndicatorDefinitions(); registerMovingAverageDefinitions(); registerWorkspaceDrawingDefaults()
  const cell = workspace.value.active, current = cell.chart
  settingsKey = preferenceKey()
  disposers.push(workspace.value.on('state:changed', savePreferences))
  const styleMenu = installChartStyleMenu(host.value.querySelector<HTMLButtonElement>('.vela-widget-style'))
  if (styleMenu) disposers.push(styleMenu.dispose)
  bindWorkspaceRenderer(current, cell.host)
  applyChartAppearance(current, theme.value)
  const drawingsByMarket = new Map<string, ReturnType<typeof current.drawings.toJSON>>()
  let drawingsMarket = current.market.symbol ?? ''
  disposers.push(current.on('load:start', event => {
    if (event.symbol === drawingsMarket) return
    const document = current.drawings.toJSON()
    if (document.drawings.length) drawingsByMarket.set(drawingsMarket, document)
    else drawingsByMarket.delete(drawingsMarket)
    drawingsMarket = event.symbol
    current.drawings.fromJSON(drawingsByMarket.get(drawingsMarket) ?? { version: 1, drawings: [] })
    current.drawings.select(null)
  }))
  const renderer = WorkspaceRenderer.forHost(cell.host)
  if (renderer) disposers.push(renderer.onPresentationChange(feature => { if (feature === 'defaultCandleSpacing') savePreferences() }))
  renderer?.bindIndicatorInteraction({ activate: () => {}, enabled: () => !current.drawings.getTool() && !current.drawings.getMode() })
  cell.resetView = () => { current.renderer.set('autoScale', true); renderer?.frameRecentCandles() }
  locale = localizeChart(host.value, () => provider?.catalog ?? [])
  disposers.push(locale, installDrawingToolbarIcons(host.value), installIndicatorHelp(host.value, () => workspace.value), installDrawingSettings(host.value, () => workspace.value))
  disposers.push(installDrawingToolbarUtilities(host.value, () => workspace.value))
  const onRange = (range: VisibleRange) => {
    // Vela can paint its resized inner canvas before this host's observer runs.
    // That intermediate frame must not replace the user's remembered range or
    // synchronize a narrower viewport into the other comparison charts.
    if (host.value && (host.value.clientWidth !== width || host.value.clientHeight !== height)) return
    if (!isVisible() || resizing || changingRange) return
    rememberedRange = { ...range }; emit('range-change', range)
  }
  if (renderer) disposers.push(renderer.onHistoryViewport(onRange))
  else disposers.push(current.on('viewport:changed', onRange))
  history = installChartHistory(current, { enabled: isVisible, onLoading: () => {}, onDepth: () => {}, onError: cause => { error.value = String(cause) } })
  disposers.push(current.on('indicator:added', separateVolume))
  disposers.push(current.on('data:unresolved', () => { loading.value = false; error.value = t('binanceMarket.chartLoadFailed') }))
  observer = new ResizeObserver(resize); observer.observe(host.value)
  window.addEventListener('pagehide', savePreferences)
  document.addEventListener('visibilitychange', activity)
  resize()
  try {
    await current.ready()
    if (disposed) return
    restorePreferences()
    locale?.refresh()
    separateVolume(); loading.value = false
    emit('ready')
  } catch (cause) { if (!disposed) { loading.value = false; error.value = String(cause) } }
})
watch(() => [props.symbol, props.timeframe, props.data] as const, () => { void switchMarket() })
watch(theme, () => { workspace.value?.setTheme(chartTheme(theme.value)); if (chart.value) applyChartAppearance(chart.value, theme.value) })
onDeactivated(() => { active = false; activity() })
onActivated(async () => { active = true; await nextTick(); if (!disposed) { resize(); activity() } })
onBeforeUnmount(() => {
  savePreferences()
  disposed = true; generation++; if (frame) cancelAnimationFrame(frame)
  observer?.disconnect(); document.removeEventListener('visibilitychange', activity)
  window.removeEventListener('pagehide', savePreferences)
  history?.dispose(); disposers.forEach(dispose => dispose())
  workspace.value?.destroy(); workspace.value = undefined; provider?.destroy()
})
defineExpose({ chart, workspace, isVisible, isResizing: () => resizing, setVisibleRange,
  isReady: () => !loading.value && !!chart.value, getVisibleRange: () => rememberedRange ?? chart.value?.getVisibleRange() ?? null })
</script>

<style>
.market-chart{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden}
.market-chart-title{flex-shrink:0;padding:7px 10px;border-bottom:1px solid var(--ui-border)}
.market-chart-host{position:relative;flex:1;min-height:0;min-width:0;overflow:hidden}
.market-chart-message{position:absolute;z-index:5;top:45px;left:50%;transform:translateX(-50%);max-width:calc(100% - 24px);margin:0;padding:7px 10px;border:1px solid var(--ui-border);background:var(--ui-panel);color:var(--ui-muted);font-size:12px}
.market-chart-error{display:flex;gap:12px;color:var(--ui-negative);overflow-wrap:anywhere}
.market-chart-error button{white-space:nowrap;text-decoration:underline}
.market-chart .vela-widget-topbar{min-height:32px;padding:2px 6px}
.market-chart .vela-widget-bottombar{min-width:0;overflow-x:auto}
.market-chart .vela-widget-style svg[data-cw-drawing-icon]{width:22px;height:22px}
.market-chart .vela-dtb svg[data-cw-drawing-icon],.market-chart .vela-dtb-flyout svg[data-cw-drawing-icon]{width:100%;height:100%}
.cw-chart-attribution:hover,.cw-chart-attribution:focus-visible{text-decoration:underline!important}
.market-chart .cw-measure-tooltip{position:absolute;z-index:21;pointer-events:none;padding:5px 8px;border:1px solid var(--vela-border);background:var(--vela-bg);font:12px/1.5 Arial,sans-serif;white-space:pre-wrap}
.market-chart .cw-measure-tooltip[hidden]{display:none}
.market-chart .cw-no-drawing-sync{display:none!important}
.market-chart div:has(> .vela-cc-btn){display:none!important}
</style>
