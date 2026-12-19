import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Chart } from 'chart.js'

import { createPersistentPageSnapshot, PAGE_SNAPSHOT_KEYS } from '@/composables/pageSnapshot'
import { useDateTime } from '@/composables/useDateTime'
import { useMoney } from '@/composables/useMoney'
import { useTheme } from '@/composables/useTheme'
import { formatMoney as formatDisplayMoney } from '@/modules/format'
import { loadHalvingChartRuntime } from './halvingChartRuntime'
import { buildHalvingChartConfig, buildHalvingTimeline, daysUntil, halvingChartRanges } from './halvingTimeline'
import { buildHalvingSnapshot, createDefaultHalvingSnapshot, normalizeHalvingSnapshot } from './pageSnapshots'
import { useHalvingMarketData } from './useHalvingMarketData'


const nextAnimationFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

export function useHalvingPage() {
  const { t } = useI18n()
  const translate = (key: string, params?: Record<string, unknown>) => String(t(key, params ?? {}))
  const { theme } = useTheme()
  const { formatDate, formatDateTime } = useDateTime()
  const { displayCurrency, toDisplayAmount, formatMoney, loadCurrencyRates } = useMoney()
  const marketData = useHalvingMarketData(translate)
  const snapshot = createPersistentPageSnapshot(
    PAGE_SNAPSHOT_KEYS.halving,
    normalizeHalvingSnapshot,
    createDefaultHalvingSnapshot(),
  )
  const chartCanvas = ref<HTMLCanvasElement | null>(null)
  const showPhases = ref(snapshot.initial.showPhases)
  const scaleType = ref<'logarithmic' | 'linear'>(snapshot.initial.scaleType)
  const compactChart = ref(false)
  const now = ref(Date.now())
  const selectedRange = ref<[number, number] | null>(null)
  let clockTimer: number | null = null
  let chartInstance: Chart | null = null
  let renderToken = 0
  let resizeObserver: ResizeObserver | null = null

  const timeline = computed(() => buildHalvingTimeline(marketData.halvingEstimate.value))
  const lastHalvingDate = computed(() => new Date(timeline.value.last.timestamp).toISOString().slice(0, 10))
  const nextHalvingDate = computed(() => timeline.value.next ? formatDate(timeline.value.next.timestamp) : null)
  const daysToHalving = computed(() => timeline.value.next ? daysUntil(timeline.value.next.timestamp, now.value) : null)
  const cycleProgress = computed(() => {
    const { last, next } = timeline.value
    if (!next) return null
    const totalDuration = next.timestamp - last.timestamp
    const elapsed = now.value - last.timestamp
    return Math.min(Math.max((elapsed / totalDuration) * 100, 0), 100).toFixed(1)
  })
  const rateMissing = computed(() => toDisplayAmount(1, 'USDT') === null)
  const chartFailed = ref(false)
  const seriesData = computed(() => marketData.historyData.value.flatMap(row => {
    const price = toDisplayAmount(row.close, 'USDT')
    return price === null ? [] : [{ x: row.timestamp, y: price }]
  }))
  const chartRanges = computed(() => {
    const data = seriesData.value
    return halvingChartRanges(timeline.value, data[0]?.x ?? timeline.value.history[0]!.timestamp,
      data[data.length - 1]?.x ?? now.value, now.value)
  })
  const visibleRange = computed(() => selectedRange.value ?? chartRanges.value.recent)
  const rangePresets = computed(() => [{ label: translate('halving.recentCycles', { count: 3 }), range: chartRanges.value.recent }])
  const overviewPoints = computed(() => seriesData.value.map(point => ({ time: point.x, value: point.y })))
  function setVisibleRange(range: [number, number]) {
    selectedRange.value = range.every((time, index) => Math.abs(time - chartRanges.value.recent[index]!) < 1) ? null : range
  }

  const syncChart = async () => {
    const token = ++renderToken
    if (!chartCanvas.value || !seriesData.value.length) {
      chartInstance?.destroy()
      chartInstance = null
      return
    }
    await nextTick()
    await nextAnimationFrame()
    if (token !== renderToken || !chartCanvas.value) return
    const runtime = await loadHalvingChartRuntime().catch(() => null)
    if (token !== renderToken || !chartCanvas.value) return
    chartFailed.value = !runtime
    if (!runtime) return
    const context = chartCanvas.value.getContext('2d')
    if (!context) return

    const config = buildHalvingChartConfig({
      timeline: timeline.value,
      now: now.value,
      t: translate,
      isDark: theme.value === 'dark',
      showPhases: showPhases.value,
      scaleType: scaleType.value,
      seriesData: seriesData.value,
      formatTick: (value) => formatMoney(value, displayCurrency.value, { maximumFractionDigits: 0 }),
      compact: compactChart.value,
      visibleRange: visibleRange.value,
    })
    if (!chartInstance) {
      chartInstance = new runtime.Chart(context, config)
      return
    }
    chartInstance.data = config.data
    chartInstance.options = config.options ?? {}
    chartInstance.update('none')
  }

  watch([seriesData, showPhases, scaleType, theme, displayCurrency, compactChart, timeline, now, visibleRange], () => {
    void syncChart()
  }, { deep: true })
  onMounted(() => {
    clockTimer = window.setInterval(() => { now.value = Date.now() }, 60_000)
    const container = chartCanvas.value?.parentElement
    if (container) {
      const updateSize = () => { compactChart.value = container.clientWidth < 640 }
      updateSize()
      resizeObserver = new ResizeObserver(updateSize)
      resizeObserver.observe(container)
    }
    void syncChart()
  })
  onDeactivated(() => {
    if (clockTimer !== null) window.clearInterval(clockTimer)
    clockTimer = null
  })
  onActivated(() => {
    if (clockTimer === null) {
      now.value = Date.now()
      clockTimer = window.setInterval(() => { now.value = Date.now() }, 60_000)
    }
  })
  snapshot.bind(
    [showPhases, scaleType],
    () => buildHalvingSnapshot({ showPhases: showPhases.value, scaleType: scaleType.value }),
  )
  onBeforeUnmount(() => {
    if (clockTimer !== null) window.clearInterval(clockTimer)
    renderToken += 1
    resizeObserver?.disconnect()
    resizeObserver = null
    chartInstance?.destroy()
    chartInstance = null
  })

  return {
    loading: marketData.loading,
    error: computed(() => rateMissing.value ? translate('dca.rateMissing', { currency: displayCurrency.value })
      : chartFailed.value ? translate('common.chartUnavailable') : marketData.error.value),
    retry: () => rateMissing.value ? loadCurrencyRates() : chartFailed.value ? syncChart() : marketData.retry(),
    chartCanvas,
    visibleRange,
    setVisibleRange,
    chartRanges,
    rangePresets,
    overviewPoints,
    priceStale: marketData.priceStale, formatDateTime,
    currentPrice: marketData.currentPrice,
    currentPriceUpdatedAt: marketData.currentPriceUpdatedAt,
    showPhases,
    scaleType,
    halvingEstimateFailed: marketData.halvingEstimateFailed,
    lastHalvingDate,
    nextHalvingDate,
    daysToHalving,
    cycleProgress,
    formatPrice: (price: number | null) => price === null ? '—' : formatDisplayMoney(price, 'USDT', { maximumFractionDigits: 2 }),
  }
}
