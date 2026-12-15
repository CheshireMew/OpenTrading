<template>
  <div class="returns-chart-wrap">
    <div v-if="sleeves.length" class="returns-legend">
      <button v-for="key in sleeves" :key="key" type="button" :data-series="key"
        :aria-pressed="!hidden.has(key)" :aria-label="name(key)"
        :title="t('strategyComparison.lineHint', { name: name(key) })"
        @click="toggle(key, $event.detail)" @keydown.esc="restore">
        <svg width="24" height="8" aria-hidden="true">
          <path d="M0 4H24" :stroke="colors[key]" stroke-width="2.5" :stroke-dasharray="dashes[key]?.join(' ')" />
        </svg>
        <span>{{ name(key) }}</span>
        <strong :class="returnClass(latest.get(key))">{{ formatReturn(latest.get(key)) }}</strong>
      </button>
    </div>
    <div ref="chartContainer" class="returns-chart" role="img" :aria-label="t('strategyComparison.chartLabel')" />
    <p v-if="!points.length" class="returns-empty">{{ t(mode === 'history' ? loading ? 'strategyComparison.historyLoading' : 'strategyComparison.historyEmpty' : 'strategyComparison.chartEmpty') }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import * as echarts from 'echarts/core'
import { LineChart } from 'echarts/charts'
import { GridComponent, TooltipComponent, LegendComponent, MarkLineComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import { useEcharts } from '@/composables/useEcharts'
import { useTheme } from '@/composables/useTheme'
import { useDateTime } from '@/composables/useDateTime'
import { DARK_PALETTE, LIGHT_PALETTE } from '@/theme/palette.mjs'
import type { ComparisonAccount, ComparisonCurvePoint } from '@/modules/tools/generatedContracts'
import { dashes, seriesColors, type Sleeve } from './series'

echarts.use([LineChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, CanvasRenderer])
const props = defineProps<{ points: ComparisonCurvePoint[]; detailPoints?: ComparisonCurvePoint[]; accounts?: ComparisonAccount[]; sleeves: Sleeve[]; startedAt: number | null; mode: 'live' | 'history'; loading?: boolean; logScale?: boolean }>()
const emit = defineEmits<{ detail: [from: number, to: number, limit: number] }>()
const plotted = computed(() => props.detailPoints?.length
  ? [...new Map([...props.points, ...props.detailPoints].map(point => [point.time, point])).values()].sort((a,b) => a.time-b.time)
  : props.points)
const { t, locale } = useI18n()
const { theme } = useTheme()
const { formatDateTime, timezone } = useDateTime()
const colors = computed(() => seriesColors(theme.value))
const hidden = ref(new Set<Sleeve>())
const lastPoint = computed(() => plotted.value[plotted.value.length - 1])
const latest = computed(() => props.accounts
  ? new Map(props.accounts.map(a => [a.id, a.return_pct]))
  : new Map(props.sleeves.map(key => [key, lastPoint.value?.[key]])))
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
function returnClass(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) return ''
  return value > 0 ? 'return-positive' : 'return-negative'
}
function tooltipContent(params: { axisValue: number }[]) {
  // The individual lines may be sampled at different times. Read one original row for every series.
  const point = byTime.value.get(params[0]?.axisValue ?? NaN)
  if (!point) return ''
  const box = document.createElement('div')
  box.className = 'returns-tooltip'
  const time = document.createElement('time')
  time.textContent = formatDateTime(point.time)
  box.append(time)
  for (const key of props.sleeves) {
    if (hidden.value.has(key)) continue
    const dot = document.createElement('i')
    dot.style.backgroundColor = colors.value[key]
    const label = document.createElement('span')
    label.textContent = name(key)
    const value = document.createElement('strong')
    value.className = returnClass(point[key])
    value.textContent = formatReturn(point[key])
    box.append(dot, label, value)
  }
  return box
}
function restore() {
  hidden.value = new Set()
}
function toggle(key: Sleeve, clicks: number) {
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
      trigger: 'axis', triggerOn: 'mousemove|click', showContent: true, confine: true,
      // Let ECharts position the popup; the formatter content owns the painted surface.
      renderMode: 'html', backgroundColor: 'transparent', borderWidth: 0, shadowBlur: 0,
      shadowColor: 'transparent', padding: 0, transitionDuration: 0,
      formatter: tooltipContent,
    },
    xAxis: { type: 'time', data: dates, boundaryGap: false,
      axisLabel: { color: palette.muted, hideOverlap: true,
        formatter: (value: number) => formatDateTime(value, years
          ? { hour: undefined, minute: undefined } : { year: undefined }) },
      axisPointer: { snap: true, triggerEmphasis: false, lineStyle: { color: palette.muted, opacity: .65 },
        label: { show: false } } },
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
      emphasis: { disabled: true },
      ...(key === baseline ? { markLine: { silent: true, symbol: 'none', label: { show: false },
        lineStyle: { color: palette.muted, opacity: .28, type: 'solid' }, data: [{ yAxis: log ? 1 : 0 }] } }
        : { markLine: { data: [] } }),
    })),
  }
}, { preferenceKey: () => `strategy-comparison:${props.mode}:${props.startedAt ?? 'pending'}`,
  onTimeRangeChange: ([from,to]) => {
    if (from < to && props.points.length > 2 && (from > props.points[0]!.time || to < props.points[props.points.length - 1]!.time))
      emit('detail', Math.floor(from), Math.ceil(to), Math.max(600, Math.min(2400, Math.ceil((chartContainer.value?.clientWidth ?? 800) * 1.5))))
  },
})
watch(() => props.sleeves.join(','), restore)
watch([plotted, () => props.sleeves.join(','), () => props.startedAt, () => props.logScale,
  () => [...hidden.value].join(','), theme, locale, timezone], renderChart)
</script>

<style scoped>
.returns-chart-wrap{position:relative;display:flex;flex-direction:column;container-type:inline-size;min-width:0;height:clamp(480px,70vh,900px)}
.returns-legend{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:2px clamp(8px,2cqw,36px);margin:0 6px 8px}
.returns-legend button{display:flex;align-items:center;gap:7px;padding:6px;border-radius:4px;line-height:1.3;font-size:12px;color:var(--ui-text);white-space:nowrap}
.returns-legend button:is(:hover,:focus-visible){background:var(--ui-hover);color:var(--ui-title)}
.returns-legend button[aria-pressed=false]{opacity:.48}
.returns-legend button[aria-pressed=false] span{text-decoration:line-through}
.returns-legend svg{flex:none}
.returns-legend span{min-width:0;white-space:normal;text-align:left;overflow-wrap:anywhere}
.returns-legend strong{margin-left:auto;font-weight:500;font-variant-numeric:tabular-nums}
.returns-chart-wrap :deep(.return-positive){color:#089981}
.returns-chart-wrap :deep(.return-negative){color:#f23645}
.returns-chart{flex:1;min-height:0;width:100%;min-width:0}
.returns-chart :deep(.returns-tooltip){display:grid;grid-template-columns:9px 1fr auto;align-items:center;gap:4px 7px;line-height:1.4;font-variant-numeric:tabular-nums;padding:9px 11px;background:#fff;border:1px solid #d5d7db;border-radius:4px;box-shadow:1px 2px 10px #0003;color:#555b65;font-size:13px}
.returns-chart :deep(.returns-tooltip time){grid-column:1/-1;margin-bottom:2px}
.returns-chart :deep(.returns-tooltip i){height:9px;border-radius:50%}
.returns-chart :deep(.returns-tooltip strong){text-align:right;padding-left:10px}
@container(max-width:439px){.returns-chart :deep(.returns-tooltip){font-size:11px;gap:2px 4px}}
.returns-empty{position:absolute;inset:50% 20px auto;text-align:center;color:var(--ui-muted);pointer-events:none;font-size:14px}
@container(max-width:999px){.returns-legend{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container(max-width:499px){
  .returns-legend{margin:0 0 6px}
  .returns-legend button{display:grid;grid-template-columns:24px minmax(0,1fr);gap:2px 6px;text-align:left;padding:4px}
  .returns-legend strong{grid-column:2;margin:0}
}
@media(max-width:640px){.returns-chart-wrap{height:clamp(420px,64vh,580px)}}
</style>
