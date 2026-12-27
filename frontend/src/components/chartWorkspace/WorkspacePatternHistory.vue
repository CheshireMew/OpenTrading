<template>
  <Teleport to="body">
    <div class="pattern-history-backdrop" @click.self="emit('close')">
      <section ref="dialogRef" class="pattern-history-dialog" role="dialog" aria-modal="true" :aria-label="cw('patternHistory')" tabindex="-1">
        <header>
          <div class="pattern-history-title">
            <div class="pattern-history-heading"><strong>{{ symbolName(symbol) }}</strong><nav class="pattern-history-periods" :aria-label="cw('timeframe')"><button v-for="option in periods" :key="option.value" type="button" :aria-pressed="selectedTimeframe===timeframes[option.value]" @click="changeTimeframe(timeframes[option.value]!)">{{ option.label }}</button></nav></div>
            <p>{{ formatDate(match.start, false, timeZone) }} — {{ formatDate(match.end, false, timeZone) }}</p>
          </div>
          <div class="pattern-history-actions"><ArrowPathIcon v-if="loading" class="pattern-history-loading" :aria-label="cw('loading')" role="img" /><button type="button" :aria-label="cw('close')" @click="emit('close')">×</button></div>
        </header>
        <div ref="host" class="pattern-history-chart" :data-timeframe="displayedTimeframe" :aria-busy="loading" />
        <footer><span class="pattern-history-key" />{{ cw('patternMatchedArea') }}<AppFeedback persistent :message="messageText(error)" :action-label="cw('patternHistoryRetry')" @action="retry()" /><span v-if="!error">{{ cw('patternHistoricalOnly') }}</span></footer>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import AppFeedback from '@/components/AppFeedback.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { VelaWorkspace } from '@luxalgo/vela/workspace'
import { ArrowPathIcon } from '@heroicons/vue/24/outline'
import { useModalDialog } from '@/composables/useModalDialog'
import { useTheme } from '@/composables/useTheme'
import { WorkspaceRenderer, chartTheme, applyChartAppearance } from '@/modules/chartWorkspace/chartPresentation'
import { PATTERN_RANGE_LAYER } from '@/modules/chartWorkspace/patternRangeLayer'
import { timeframes, velaSymbol, velaTimeframe } from '@/modules/chartWorkspace/marketIdentity'
import { workspacePeriodOptions } from '@/modules/chartWorkspace/cellTimeframes'
import { periodEnd, periodStart } from '@/modules/chartWorkspace/replayModel'
import {supportsTimeframe} from '@/modules/chartWorkspace/intervals.mjs'
import { cw, formatDate, messageText, symbolName } from '@/modules/chartWorkspace/locale'
import { chartApi, type ChartBar, type PatternMatch, type ChartSymbol } from '@/modules/chartWorkspace/api'

const props = defineProps<{ match: PatternMatch; symbol: ChartSymbol; timeframe: string; timeZone: string; cutoff: number }>()
const emit = defineEmits<{ close: [] }>()
const { theme } = useTheme(), host = ref<HTMLElement>(), opened = ref(true)
const { dialogRef } = useModalDialog(opened, () => emit('close'))
const selectedTimeframe = ref(props.timeframe), loading = ref(false), error = ref('')
const displayedTimeframe = ref(props.timeframe)
const periods = computed(() => workspacePeriodOptions(props.symbol))
let workspace: VelaWorkspace | undefined, disposed = false, generation = 0
// Limit fetched history, while leaving pan and zoom to the native chart.
const CONTEXT_BARS = 60
let rows = seed(props.timeframe), failedTimeframe: string | undefined
let abort: AbortController | undefined
function step(tf: string, time: number) { return periodEnd(time, tf) - periodStart(time, tf) }
function shift(time: number, tf: string, count: number) {
  if (tf.endsWith('M')) { const date = new Date(time); return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + Number(tf.slice(0,-1))*count, 1) }
  for(let index=0;index<Math.abs(count);index++)time=count<0?periodStart(time-1,tf):periodEnd(time,tf)
  return time
}
function context(tf: string) {
  return { from: Math.max(0, shift(periodStart(props.match.start, tf), tf, -CONTEXT_BARS)),
    to: Math.min(Math.floor(props.cutoff), shift(periodEnd(props.match.end - 1, tf), tf, CONTEXT_BARS)) }
}
function seed(tf: string) {
  if (tf !== props.timeframe) return []
  const bounds = context(tf)
  return [...props.match.bars, ...props.match.future].filter(bar => bar.time >= bounds.from && bar.time < bounds.to && bar.closeTime <= props.cutoff)
}
async function page(from: number, to: number, tf: string, signal: AbortSignal) {
  const result: ChartBar[] = []
  // The viewport may contain fractional milliseconds. The API uses integer,
  // inclusive bounds; retain the half-open [from, to) interval when converting.
  const end = Math.min(Math.ceil(to) - 1, Math.floor(props.cutoff))
  let cursor = Math.max(0, Math.ceil(from))
  while (cursor <= end && !signal.aborted) {
    const response = await chartApi.bars({ symbol: props.symbol.id, timeframe: tf, start: cursor, end, limit: 1000 }, signal)
    if (signal.aborted) return []
    result.push(...response.bars.filter(bar => bar.time >= from && bar.time < to && bar.closeTime <= props.cutoff))
    const last = response.bars[response.bars.length - 1]
    if (!last || response.bars.length < 1000 || last.closeTime <= cursor) break
    cursor = Math.ceil(last.closeTime)
  }
  return result
}
async function load(tf: string) {
  if (disposed || !workspace) return
  const epoch = ++generation
  abort?.abort()
  const controller = abort = new AbortController(), bounds = context(tf)
  selectedTimeframe.value = tf; loading.value = true; error.value = ''
  try {
    const received = await page(bounds.from, bounds.to, tf, controller.signal)
    if (disposed || epoch !== generation || controller.signal.aborted) return
    const next = [...new Map([...seed(tf), ...received].map(bar => [bar.time, bar])).values()].sort((a, b) => a.time - b.time)
    if (!next.length) throw new Error(cw('patternHistoryEmpty'))
    await workspace.active.chart.setMarket({ data: next, timeframe: velaTimeframe(tf) })
    if (disposed || epoch !== generation) return
    rows = next; displayedTimeframe.value = tf
    const size = step(tf, rows[0]!.time)
    workspace.active.chart.setVisibleRange({ from: rows[0]!.time - size / 2, to: rows[rows.length - 1]!.closeTime + size / 2 })
    markRange()
    failedTimeframe = undefined
  } catch (cause) {
    if (!disposed && epoch === generation && !controller.signal.aborted) {
      error.value = cause instanceof Error ? cause.message : String(cause); failedTimeframe = tf
      selectedTimeframe.value = displayedTimeframe.value
      controller.abort()
    }
  } finally {
    if (epoch === generation) loading.value = false
  }
}
function markRange() {
  if (workspace) WorkspaceRenderer.forHost(workspace.active.host)?.setNativeData(PATTERN_RANGE_LAYER,
    { bars: [], start: props.match.start, end: props.match.end })
}
function retry() { void load(failedTimeframe ?? selectedTimeframe.value) }
function changeTimeframe(value: string) {
  if (!supportsTimeframe(props.symbol,value) || value === selectedTimeframe.value || !workspace) return
  void load(value)
}
onMounted(async () => {
  await nextTick()
  if (!host.value || disposed) return
  const timeframe = velaTimeframe(props.timeframe)
  workspace = new VelaWorkspace(host.value, { layout: '1', symbol: velaSymbol(props.symbol.id), timeframe,
    data: rows, live: false, volume: false, watermark: false, persist: false, renderer: WorkspaceRenderer,
    timezone: props.timeZone, topbar: { left: [], right: [] }, statusline: false, bottombar: false, drawings: false,
    animations: { intro: false, zoom: false, pan: false, autoscale: false }, theme: chartTheme(theme.value) })
  await workspace.active.chart.ready()
  if (disposed) return
  const chart = workspace.active.chart
  applyChartAppearance(chart, theme.value)
  markRange()
  const span = rows[rows.length - 1]!.closeTime - rows[0]!.time
  const initial = { from: rows[0]!.time - span * .04, to: rows[rows.length - 1]!.closeTime + span * .04 }
  chart.setVisibleRange(initial)
  void load(props.timeframe)
})
watch(theme, value => { workspace?.setTheme(chartTheme(value)); if (workspace) applyChartAppearance(workspace.active.chart, value) })
onBeforeUnmount(() => { disposed = true; generation++; abort?.abort(); workspace?.destroy() })
</script>

<style scoped>
.pattern-history-title{flex:1;min-width:0}.pattern-history-heading{display:flex;align-items:center;gap:16px;min-width:0}.pattern-history-heading>strong{flex-shrink:0;white-space:nowrap;font-size:14px}.pattern-history-periods{display:flex;align-items:center;gap:2px;min-width:0;overflow-x:auto;scrollbar-width:thin}.pattern-history-dialog .pattern-history-periods button{flex-shrink:0;width:auto;height:30px;padding:0 8px;font:12px Arial,"Microsoft YaHei",sans-serif;color:var(--ui-muted);white-space:nowrap}.pattern-history-dialog .pattern-history-periods button[aria-pressed=true]{color:var(--ui-text);background:var(--ui-hover);font-weight:600}.pattern-history-actions{display:flex;align-items:center;gap:12px;flex-shrink:0}.pattern-history-loading{width:16px;height:16px;color:var(--ui-muted);animation:pattern-history-spin 1s linear infinite}.pattern-history-error{display:flex;align-items:center;gap:10px;color:var(--ui-negative,#ee6b7b)}.pattern-history-error button{font:inherit!important;width:auto!important;height:auto!important;padding:2px 6px;text-decoration:underline}@keyframes pattern-history-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.pattern-history-loading{animation:none}}
.pattern-history-backdrop{position:fixed;inset:0;z-index:95;background:#0009;display:grid;place-items:center;padding:16px}.pattern-history-dialog{width:min(1080px,96vw);height:min(700px,88vh);display:flex;flex-direction:column;background:var(--ui-panel);color:var(--ui-text);border:1px solid var(--ui-border);border-radius:10px;overflow:hidden;box-shadow:0 16px 70px #0005}.pattern-history-dialog header{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid var(--ui-border);gap:12px}.pattern-history-dialog header p{font-size:12px;color:var(--ui-muted);margin:5px 0 0}.pattern-history-dialog button{border:0;background:transparent;color:inherit;font-size:24px;cursor:pointer;width:32px;height:32px;border-radius:5px}.pattern-history-dialog button:hover{background:var(--ui-hover)}.pattern-history-chart{flex:1;min-height:0}.pattern-history-dialog footer{display:flex;gap:8px;align-items:center;padding:10px 18px;font-size:12px;border-top:1px solid var(--ui-border);color:var(--ui-muted)}.pattern-history-dialog footer>span:last-child{margin-left:auto}.pattern-history-key{width:12px;height:12px;background:#16b6e52c;border:1px dashed #16b6e5}@media(max-width:600px){.pattern-history-dialog footer{flex-wrap:wrap}.pattern-history-dialog footer>span:last-child{margin-left:0;width:100%}}
</style>
