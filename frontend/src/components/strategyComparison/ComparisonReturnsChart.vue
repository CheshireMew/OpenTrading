<template>
  <div class="returns-chart-wrap">
    <div ref="chartContainer" class="returns-chart" role="img" :aria-label="t('strategyComparison.chartLabel')" />
    <p v-if="!points.length" class="returns-empty">{{ t(mode === 'history' ? loading ? 'strategyComparison.historyLoading' : 'strategyComparison.historyEmpty' : 'strategyComparison.chartEmpty') }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import * as echarts from 'echarts/core'
import { LineChart } from 'echarts/charts'
import { GridComponent, TooltipComponent, LegendComponent, MarkLineComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import { useEcharts } from '@/composables/useEcharts'
import { useTheme } from '@/composables/useTheme'
import { useDateTime } from '@/composables/useDateTime'
import { DARK_PALETTE, LIGHT_PALETTE } from '@/theme/palette.mjs'
import type { ComparisonCurvePoint, ComparisonAccount } from '@/modules/tools/generatedContracts'

echarts.use([LineChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, CanvasRenderer])
const props = defineProps<{ points: ComparisonCurvePoint[]; detailPoints?: ComparisonCurvePoint[]; sleeves: ComparisonAccount['id'][]; startedAt: number | null; mode: 'live' | 'history'; loading?: boolean }>()
const emit = defineEmits<{ detail: [from: number, to: number, limit: number] }>()
const plotted = computed(() => props.detailPoints?.length
  ? [...new Map([...props.points, ...props.detailPoints].map(point => [point.time, point])).values()].sort((a,b) => a.time-b.time)
  : props.points)
const { t, locale } = useI18n()
const { theme } = useTheme()
const { formatDateTime, timezone } = useDateTime()
const colors = { donchian: '#5086f5', momentum: '#089981', neutral: '#e85d75', aroon_v2: '#a371f7', supertrend: '#d69b35', ema20_5m: '#46b9d0', buy_hold: '#8b8b8b' }
const { chartContainer, renderChart } = useEcharts(() => {
  const palette = theme.value === 'dark' ? DARK_PALETTE : LIGHT_PALETTE
  const dates = [...new Set(plotted.value.map(p => new Date(p.time).toISOString()))]
  return {
    animation: false,
    color: props.sleeves.map(key => colors[key]),
    legend: { type: 'scroll', top: 0, left: 16, icon: 'roundRect', itemWidth: 18, itemHeight: 3, itemGap: 24,
      textStyle: { color: palette.text, fontSize: 12 } },
    grid: { top: 46, left: 16, right: 24, bottom: 38, containLabel: true },
    tooltip: { trigger: 'axis', renderMode: 'richText',
      valueFormatter: (value: unknown) => {
        const amount = Array.isArray(value) ? value[1] : value
        return typeof amount === 'number' && Number.isFinite(amount)
          ? `${amount.toLocaleString(locale.value, { maximumFractionDigits: 3 })}%` : '—'
      } },
    xAxis: { type: 'time', data: dates, boundaryGap: false,
      axisLabel: { color: palette.muted, hideOverlap: true,
        formatter: (value: number) => formatDateTime(value, { year: undefined, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) },
      axisPointer: { label: { formatter: ({ value }: { value: number }) => formatDateTime(value) } } },
    yAxis: { type: 'value', scale: true, min: props.points.length ? undefined : -1, max: props.points.length ? undefined : 1,
      axisLabel: { color: palette.muted, formatter: '{value}%' },
      splitLine: { lineStyle: { color: palette.grid } } },
    series: props.sleeves.map((key, index) => ({ id: key, name: t(`strategyComparison.names.${key}`), type: 'line', connectNulls: false,
      // Keep representative points at the visible pixel density; resample on zoom and resize.
      sampling: 'lttb',
      showSymbol: plotted.value.length === 1, symbolSize: 4, data: plotted.value.map(p => [p.time, p[key] ?? null]),
      lineStyle: { width: key === 'buy_hold' ? 1.5 : 2, type: key === 'buy_hold' ? 'dashed' : 'solid' },
      ...(index === 0 ? { markLine: { silent: true, symbol: 'none', label: { show: false },
        lineStyle: { color: palette.muted, opacity: .45, type: 'dashed' }, data: [{ yAxis: 0 }] } } : {}),
    })),
  }
}, { preferenceKey: () => `strategy-comparison:${props.mode}:${props.startedAt ?? 'pending'}`,
  onTimeRangeChange: ([from,to]) => {
    if (from < to && props.points.length > 2 && (from > props.points[0]!.time || to < props.points[props.points.length - 1]!.time))
      emit('detail', Math.floor(from), Math.ceil(to), Math.max(600, Math.min(2400, Math.ceil((chartContainer.value?.clientWidth ?? 800) * 1.5))))
  },
})
watch([plotted, () => props.sleeves.join(','), () => props.startedAt, theme, locale, timezone], renderChart)
</script>

<style scoped>
.returns-chart-wrap{position:relative;min-width:0}.returns-chart{height:clamp(480px,70vh,900px);width:100%;min-width:0}.returns-empty{position:absolute;inset:45% 20px auto;text-align:center;color:var(--ui-muted);pointer-events:none;font-size:14px}
@media(max-width:640px){.returns-chart{height:340px}}
</style>
