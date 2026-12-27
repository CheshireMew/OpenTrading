import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, reactive, ref, watch, type WatchStopHandle } from 'vue'

import { createPersistentPageSnapshot, PAGE_SNAPSHOT_KEYS } from '@/composables/pageSnapshot'
import { ensureSymbolCatalogLoaded, isIndexSymbol } from '@/modules/market'
import type { CandlestickData } from '@/modules/market/contracts'
import type { MarketSymbolSearchResponse } from '@/modules/market/contracts'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { useRequestError } from '@/composables/useRequestError'
import { toolsApi } from './api'
import { buildCompareSnapshot, createDefaultCompareSnapshot, createEmptyCompareSnapshot, normalizeCompareSnapshot } from './pageSnapshots'

interface ChartComponentRef {
  isVisible: () => boolean
  isResizing: () => boolean
  isReady: () => boolean
  setVisibleRange: (range: { from: number; to: number }) => void
  getVisibleRange: () => { from: number; to: number } | null
}

export function useComparePage() {
  const { t } = useI18n()
  const route = useRoute()
  const pageSnapshot = createPersistentPageSnapshot(PAGE_SNAPSHOT_KEYS.compare, normalizeCompareSnapshot, createEmptyCompareSnapshot())
  const restoredSnapshot = pageSnapshot.initial
  let snapshotStop: WatchStopHandle | null = null
  let disposed = false

  const config = reactive({ ...restoredSnapshot.config })

  const loading = ref(false)
  const initialized = ref(false)
  const { error: errorMessage, setError, clearError } = useRequestError(t)
  const initializing = ref(false)
  const ready = ref(false)
  const dataA = ref<CandlestickData[]>([])
  const dataB = ref<CandlestickData[]>([])
  const dataRatio = ref<CandlestickData[]>([])
  const chartARef = ref<ChartComponentRef | null>(null)
  const chartBRef = ref<ChartComponentRef | null>(null)
  const chartRatioRef = ref<ChartComponentRef | null>(null)
  const resultSymbols = reactive({ symbolA: '', symbolB: '' })
  const statistics = ref<Awaited<ReturnType<typeof toolsApi.comparePairs>>['statistics'] | null>(null)
  const ratioSource = ref<Pick<Awaited<ReturnType<typeof toolsApi.comparePairs>>, 'ratio_price_basis' | 'ratio_source_symbol' | 'ratio_source_exchange' | 'ratio_sample_timeframe'> | null>(null)
  const hasData = computed(() => dataA.value.length > 0 && dataB.value.length > 0 && dataRatio.value.length > 0)
  let inputVersion = 0, requestVersion = 0
  let initialRangeFrame = 0
  let requestController: AbortController | undefined
  watch(config, () => {
    inputVersion++
    if (requestController) { requestController.abort(); requestController = undefined; loading.value = false }
    dataA.value = []; dataB.value = []; dataRatio.value = []; statistics.value = null
    ratioSource.value = null
    resultSymbols.symbolA = ''; resultSymbols.symbolB = ''
  }, { deep: true, flush: 'sync' })

  const chartRefs = [chartARef, chartBRef, chartRatioRef]
  let synchronizing = false
  const syncRange = (source: string, next: { from: number; to: number }) => {
    const index = ['a', 'b', 'ratio'].indexOf(source)
    if (initialRangeFrame || synchronizing || !chartRefs[index]?.value?.isVisible()
      || chartRefs[index]?.value?.isResizing() || !Number.isFinite(next.from) || !Number.isFinite(next.to) || next.to <= next.from) return
    synchronizing = true
    try {
      chartRefs.forEach((target, targetIndex) => {
        if (targetIndex === index || !target.value) return
        const current = target.value.getVisibleRange()
        if (!current || Math.abs(current.from - next.from) > 1 || Math.abs(current.to - next.to) > 1) target.value.setVisibleRange(next)
      })
    } finally { synchronizing = false }
  }
  const syncCharts = () => {
    if (!hasData.value || chartRefs.some(target => !target.value?.isReady())) return
    if (initialRangeFrame) cancelAnimationFrame(initialRangeFrame)
    const rows = dataRatio.value, first = rows[0]!.time * 1000, last = rows[rows.length - 1]!.time * 1000
    const step = rows.length > 1 ? last - rows[rows.length - 2]!.time * 1000 : 86400000
    const range = { from: first - step / 2, to: last + step / 2 }
    const initialize = () => {
      if (disposed || !hasData.value) { initialRangeFrame = 0; return }
      if (chartRefs.some(target => target.value?.isResizing())) { initialRangeFrame = requestAnimationFrame(initialize); return }
      chartRefs.forEach(target => target.value?.setVisibleRange(range))
      initialRangeFrame = 0
    }
    initialRangeFrame = requestAnimationFrame(initialize)
  }

  const fetchComparisonData = async () => {
    if (disposed) return
    if (!canCompare.value) {
      setError(null, 'compare.invalidConfig')
      return
    }
    loading.value = true
    requestController?.abort(); requestController = undefined
    const request = ++requestVersion
    let inputs = inputVersion
    const current = () => !disposed && request === requestVersion && inputs === inputVersion
    clearError()
    try {
      await ensureSymbolCatalogLoaded()
      if (!current()) return
      if (isIndexSymbol(config.symbolA) || isIndexSymbol(config.symbolB)) {
        config.timeframe = '1d'
      }
      inputs = inputVersion
      const payload = {
        symbol_a: config.symbolA,
        symbol_b: config.symbolB,
        days: config.days,
        timeframe: config.timeframe,
      }
      const controller = requestController = new AbortController()
      const response = await toolsApi.comparePairs(payload, controller.signal)
      if (!current()) return
      dataA.value = response.data_a || []
      dataB.value = response.data_b || []
      dataRatio.value = response.ratio_ohlc || []
      resultSymbols.symbolA = payload.symbol_a
      resultSymbols.symbolB = payload.symbol_b
      statistics.value = response.statistics
      ratioSource.value = { ratio_price_basis: response.ratio_price_basis, ratio_source_symbol: response.ratio_source_symbol,
        ratio_source_exchange: response.ratio_source_exchange, ratio_sample_timeframe: response.ratio_sample_timeframe }
      nextTick(() => {
        if (current()) syncCharts()
      })
    } catch (error) {
      console.error('Comparison fetch failed', error)
      if (current()) setError(error, 'compare.loadFailed')
    } finally {
      if (request === requestVersion) { loading.value = false; requestController = undefined }
    }
  }

  const handleSymbolSelect = (item: MarketSymbolSearchResponse) => {
    if (item.asset_class === 'index') config.timeframe = '1d'
  }

  const symbolLabel = (symbol: string) => isIndexSymbol(symbol) || symbol.includes('/') || symbol.includes(':') ? symbol : `${symbol}/USDT`

  let routeInputKey: string | undefined
  const applyRouteInputs = () => {
    const key = JSON.stringify([route.query.symbol_a, route.query.symbol_b, route.query.days, route.query.timeframe])
    if (key === routeInputKey) return
    routeInputKey = key
    const queryDays = Number(route.query.days)
    if (typeof route.query.symbol_a === 'string' && route.query.symbol_a) config.symbolA = route.query.symbol_a
    if (typeof route.query.symbol_b === 'string' && route.query.symbol_b) config.symbolB = route.query.symbol_b
    if (Number.isFinite(queryDays) && queryDays >= 1 && queryDays <= 90) config.days = queryDays
    if (typeof route.query.timeframe === 'string' && ['5m', '15m', '1h', '4h', '1d', '1w', '1M'].includes(route.query.timeframe)) config.timeframe = route.query.timeframe
  }
  const applyActiveRoute = () => {
    if (route.name === 'Compare' && ready.value) applyRouteInputs()
  }
  watch(() => [route.name, route.query.symbol_a, route.query.symbol_b, route.query.days, route.query.timeframe], applyActiveRoute)
  applyRouteInputs()

  const initialize = async () => {
    if (initializing.value || disposed) return
    initializing.value = true
    const initialConfig = { ...config }
    clearError()
    try {
      const [response] = await Promise.all([
        toolsApi.getContract(),
        ensureSymbolCatalogLoaded(),
      ])
      if (disposed) return
      const defaultSnapshot = createDefaultCompareSnapshot(response)
      const defaults = pageSnapshot.hasStoredData
        ? normalizeCompareSnapshot(restoredSnapshot, defaultSnapshot).config
        : defaultSnapshot.config
      for (const key of ['symbolA', 'symbolB', 'timeframe'] as const) {
        if (!initialConfig[key] && config[key] === initialConfig[key]) config[key] = defaults[key]
      }
      if (initialConfig.days === 0 && config.days === initialConfig.days) config.days = defaults.days
      applyRouteInputs()
      if (!snapshotStop) {
        snapshotStop = pageSnapshot.bind(
          config,
          () => buildCompareSnapshot(config, defaultSnapshot),
        )
      }
      ready.value = true
    } catch (error) {
      if (!disposed) setError(error, 'compare.initializeFailed')
    } finally {
      initialized.value = true
      initializing.value = false
    }
  }
  onMounted(() => { void initialize() })
  onActivated(() => {
    if (!ready.value && initialized.value) void initialize()
    else applyActiveRoute()
  })

  onBeforeUnmount(() => {
    disposed = true
    if (initialRangeFrame) cancelAnimationFrame(initialRangeFrame)
    requestController?.abort()
    snapshotStop?.()
    snapshotStop = null
  })

  const canCompare = computed(() => (
    ready.value && Boolean(config.symbolA)
    && Boolean(config.symbolB)
    && config.symbolA !== config.symbolB
    && Number.isFinite(config.days)
    && config.days >= 1
    && config.days <= 90
    && ['5m', '15m', '1h', '4h', '1d', '1w', '1M'].includes(config.timeframe)
  ))

  return {
    config,
    loading,
    initialized,
    initializing,
    ready,
    initialize,
    errorMessage,
    hasData,
    resultSymbols,
    dataA,
    dataB,
    dataRatio,
    statistics,
    ratioSource,
    chartARef,
    chartBRef,
    chartRatioRef,
    syncCharts,
    syncRange,
    fetchComparisonData,
    handleSymbolSelect,
    symbolLabel,
    canCompare,
  }
}

