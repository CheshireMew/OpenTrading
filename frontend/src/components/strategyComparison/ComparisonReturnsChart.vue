<template>
  <div class="returns-chart-wrap">
    <div v-if="sleeves.length" class="returns-legend">
      <button v-for="key in sleeves" :key="key" type="button" :data-series="key"
        :aria-pressed="!hidden.has(key)" :aria-label="name(key)"
        :title="t('strategyComparison.lineHint', { name: name(key) })"
        @mouseenter="highlight(key)" @mouseleave="highlight()" @focus="highlight(key)" @blur="highlight()"
        @click="toggle(key, $event.detail)" @keydown.esc="restore">
        <svg width="24" height="8" aria-hidden="true">
          <path d="M0 4H24" :stroke="colors[key]" stroke-width="2.5" :stroke-dasharray="dashes[key]?.join(' ')" />
        </svg>
        <span>{{ t(`strategyComparison.legend.${key}`) }}</span>
        <strong>{{ formatReturn(reading?.[key]) }}</strong>
      </button>
    </div>
    <div ref="chartContainer" class="returns-chart" role="img" :aria-label="t('strategyComparison.chartLabel')" />
    <p v-if="!points.length" class="returns-empty">{{ t(mode === 'history' ? loading ? 'strategyComparison.historyLoading' : 'strategyComparison.historyEmpty' : 'strategyComparison.chartEmpty') }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import * as echarts from 'echarts/core'
import { LineChart } from 'echarts/charts'
import { GridComponent, TooltipComponent, LegendComponent, MarkLineComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import { useEcharts } from '@/composables/useEcharts'
import { useTheme } from '@/composables/useTheme'
import { useDateTime } from '@/composables/useDateTime'
import { DARK_PALETTE, LIGHT_PALETTE } from '@/theme/palette.mjs'
import type { ComparisonCurvePoint } from '@/modules/tools/generatedContracts'
import { dashes, seriesColors, type Sleeve } from './series'

echarts.use([LineChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, CanvasRenderer])
const props = defineProps<{ points: ComparisonCurvePoint[]; detailPoints?: ComparisonCurvePoint[]; sleeves: Sleeve[]; startedAt: number | null; mode: 'live' | 'history'; loading?: boolean; logScale?: boolean }>()
const emit = defineEmits<{ detail: [from: number, to: number, limit: number] }>()
const plotted = computed(() => props.detailPoints?.length
  ? [...new Map([...props.points, ...props.detailPoints].map(point => [point.time, point])).values()].sort((a,b) => a.time-b.time)
  : props.points)
const { t, locale } = useI18n()
const { theme } = useTheme()
const { formatDateTime, timezone } = useDateTime()
const colors = computed(() => seriesColors(theme.value))
const hidden = ref(new Set<Sleeve>())
const cursor = shallowRef<ComparisonCurvePoint>()
const lastPoint = computed(() => plotted.value[plotted.value.length - 1])
const reading = computed(() => cursor.value ?? lastPoint.value)
const byTime = computed(() => new Map(plotted.value.map(p => [p.time, p])))
const percent = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 3 }))
const moving = computed(() => new Set(props.sleeves.filter(key => plotted.value.some(p => p[key]))))

function name(key: Sleeve) {
  return key === 'supertrend' && props.sleeves.includes('structure_1h')
    ? t('strategyComparison.superMomentum') : t(`strategyComparison.names.${key}`)
}
function formatReturn(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? percent.value.format(value) + '%' : '—'
}
function chart() {
  return chartContainer.value ? echarts.getInstanceByDom(chartContainer.value) : undefined
}
function highlight(key?: Sleeve) {
  const instance = chart()
  instance?.dispatchAction({ type: 'downplay' })
  if (key && !hidden.value.has(key)) instance?.dispatchAction({ type: 'highlight', seriesId: key })
}
function restore() {
  hidden.value = new Set()
}
function toggle(key: Sleeve, clicks: number) {
  highlight()
  if (clicks === 2) {
    hidden.value = new Set(props.sleeves.filter(k => k !== key))
  } else if (hidden.value.has(key)) {
    hidden.value.delete(key)
  } else if (hidden.value.size === props.sleeves.length - 1) {
    restore()
  } else {
    hidden.value.add(key)
  }
}
defineExpose({ restore, filtered: computed(() => hidden.value.size > 0) })

const { chartContainer, renderChart } = useEcharts(() => {
  const palette = theme.value === 'dark' ? DARK_PALETTE : LIGHT_PALETTE
  // The initial equity and the first fill can share a timestamp. Keep both observations
  // in the series, but give the zoom controller strictly increasing time coordinates.
  const dates = Array.from(byTime.value.keys(), time => new Date(time).toISOString())
  const log = props.logScale && dates.length > 0
  const baseline = props.sleeves.find(key => !hidden.value.has(key))
  const years = (lastPoint.value?.time ?? 0) - (plotted.value[0]?.time ?? 0) > 365 * 86400000
  return {
    animation: false,
    legend: { show: false, selected: Object.fromEntries(props.sleeves.map(k => [name(k), !hidden.value.has(k)])) },
    grid: { top: 18, left: 12, right: 20, bottom: 36, containLabel: true },
    tooltip: {
      trigger: 'axis', showContent: false, triggerOn: 'mousemove|click',
      valueFormatter: (value: unknown) => {
        const amount = Array.isArray(value) ? value[1] : value
        return formatReturn(log && typeof amount === 'number' ? (amount - 1) * 100 : amount)
      },
    },
    xAxis: { type: 'time', data: dates, boundaryGap: false,
      axisLabel: { color: palette.muted, hideOverlap: true,
        formatter: (value: number) => formatDateTime(value, years
          ? { hour: undefined, minute: undefined } : { year: undefined }) },
      axisPointer: { snap: true, triggerEmphasis: false, lineStyle: { color: palette.muted, opacity: .65 },
        label: { show: true, backgroundColor: palette.hover, color: palette.title, fontSize: 11,
          formatter: ({ value }: { value: number }) => formatDateTime(value) } } },
    // Logarithms apply to equity / starting equity. Raw returns can be negative or zero.
    yAxis: { type: log ? 'log' : 'value', logBase: 2, scale: true,
      min: dates.length ? undefined : -1, max: dates.length ? undefined : 1,
      axisLabel: { color: palette.muted, hideOverlap: true,
        formatter: (v: number) => formatReturn(log ? (v - 1) * 100 : v) },
      splitLine: { lineStyle: { color: palette.grid } } },
    dataZoom: [
      { type: 'inside', xAxisIndex: 0, zoomOnMouseWheel: 'ctrl' },
      { type: 'slider', xAxisIndex: 0, bottom: 0, height: 12, showDetail: false, showDataShadow: false,
        borderColor: palette.border, backgroundColor: palette.panel, fillerColor: palette.hover,
        handleStyle: { color: palette.muted, borderColor: palette.muted }, moveHandleStyle: { color: palette.borderStrong } },
    ],
    series: props.sleeves.map(key => ({
      id: key, name: name(key), type: 'line', connectNulls: false, sampling: 'lttb',
      showSymbol: plotted.value.length === 1, symbolSize: 4,
      data: plotted.value.map(p => {
        const value = p[key]
        return [p.time, value == null ? null : log ? 1 + value / 100 : value]
      }),
      itemStyle: { color: colors.value[key] },
      lineStyle: { color: colors.value[key], width: key === 'buy_hold' ? 1.25 : 1.6,
        opacity: moving.value.has(key) ? 1 : .42, type: dashes[key] ?? 'solid' },
      emphasis: { focus: 'series', lineStyle: { width: 2.6, opacity: 1 } },
      blur: { lineStyle: { opacity: .13 } },
      ...(key === baseline ? { markLine: { silent: true, symbol: 'none', label: { show: false },
        lineStyle: { color: palette.muted, opacity: .28, type: 'solid' }, data: [{ yAxis: log ? 1 : 0 }] } }
        : { markLine: { data: [] } }),
    })),
  }
}, { preferenceKey: () => `strategy-comparison:${props.mode}:${props.startedAt ?? 'pending'}`,
  onTimeRangeChange: ([from,to]) => {
    cursor.value = undefined
    if (from < to && props.points.length > 2 && (from > props.points[0]!.time || to < props.points[props.points.length - 1]!.time))
      emit('detail', Math.floor(from), Math.ceil(to), Math.max(600, Math.min(2400, Math.ceil((chartContainer.value?.clientWidth ?? 800) * 1.5))))
  },
})
onMounted(async () => {
  await nextTick()
  // Read all eight values from the same source timestamp, even after per-line pixel sampling.
  const instance = chart()
  instance?.on('updateAxisPointer', (event: unknown) => {
    const { axesInfo } = event as { axesInfo?: { axisDim: string; value: number }[] }
    const time = axesInfo?.find(axis => axis.axisDim === 'x')?.value
    cursor.value = time == null ? undefined : byTime.value.get(time)
  })
  instance?.on('globalout', () => { cursor.value = undefined })
})
watch(() => props.sleeves.join(','), restore)
watch([plotted, () => props.sleeves.join(','), () => props.startedAt, () => props.logScale,
  () => [...hidden.value].join(','), theme, locale, timezone], () => {
  cursor.value = undefined
  void renderChart()
})
</script>

<style scoped>
.returns-chart-wrap{position:relative;display:flex;flex-direction:column;container-type:inline-size;min-width:0;height:clamp(480px,70vh,900px)}
.returns-legend{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:2px clamp(8px,2cqw,36px);margin:0 6px 8px}
.returns-legend button{display:flex;align-items:center;gap:7px;padding:6px;border-radius:4px;line-height:1.3;font-size:12px;color:var(--ui-text);white-space:nowrap}
.returns-legend button:is(:hover,:focus-visible){background:var(--ui-hover);color:var(--ui-title)}
.returns-legend button[aria-pressed=false]{opacity:.48}
.returns-legend button[aria-pressed=false] span{text-decoration:line-through}
.returns-legend strong{margin-left:auto;font-weight:500;font-variant-numeric:tabular-nums}
.returns-chart{flex:1;min-height:0;width:100%;min-width:0}
.returns-empty{position:absolute;inset:50% 20px auto;text-align:center;color:var(--ui-muted);pointer-events:none;font-size:14px}
@container(max-width:859px){.returns-legend{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container(max-width:439px){
  .returns-legend{margin:0 0 6px}
  .returns-legend button{display:grid;grid-template-columns:24px 1fr;gap:2px 6px;text-align:left;padding:4px}
  .returns-legend strong{grid-column:2;margin:0}
}
@media(max-width:640px){.returns-chart-wrap{height:clamp(420px,64vh,580px)}}
</style>
