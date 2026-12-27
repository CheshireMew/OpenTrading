import { computed, onActivated, onBeforeUnmount, onMounted, reactive, ref, watch, type WatchStopHandle } from 'vue'
import { useI18n } from 'vue-i18n'

import { createPersistentPageSnapshot, PAGE_SNAPSHOT_KEYS } from '@/composables/pageSnapshot'
import { ensureSymbolCatalogLoaded, isIndexSymbol } from '@/modules/market'
import { useTheme } from '@/composables/useTheme'
import { useMoney } from '@/composables/useMoney'
import { useUserPreferences } from '@/composables/useUserPreferences'
import { useRequestError } from '@/composables/useRequestError'
import type { DCAResponse, SimulateDcaCommand } from './contracts'
import { toolsApi } from './api'
import { buildDcaSnapshot, createDefaultDcaConfig, createEmptyDcaSnapshot, normalizeDcaConfig, normalizeDcaSnapshot } from './pageSnapshots'
import { createEmptyMarketData, useDcaMarketContext } from './useDcaMarketContext'
import { useDcaCharts } from './useDcaCharts'
import { localIsoDateDaysAgo, todayLocalIsoDate } from '@/utils/localDate'

export function useDcaPage() {
  const { theme } = useTheme()
  const { t, locale } = useI18n()
  const { timezone, setTimezone } = useUserPreferences()
  const { displayCurrency, fromDisplayAmount, formatDisplayNumber, formatMoney, loadCurrencyRates, loadingRates } = useMoney()
  const pageSnapshot = createPersistentPageSnapshot(
    PAGE_SNAPSHOT_KEYS.dca,
    normalizeDcaSnapshot,
    createEmptyDcaSnapshot(),
  )
  const restoredSnapshot = pageSnapshot.initial
  const config = reactive(normalizeDcaConfig(restoredSnapshot.config))
  if (!config.start_date) config.start_date = localIsoDateDaysAgo(365)
  config.timezone = timezone.value
  let snapshotStop: WatchStopHandle | null = null
  let disposed = false
  const strategyKeys = ref<string[]>([])
  const multiplierDefault = ref(0)
  const dcaMaxDays = ref(3650)
  const marketReady = ref(false)

  const loading = ref(false)
  const { error: errorMessage, setError, clearError } = useRequestError(t)
  const initializing = ref(false)
  const { error: initializationError, setError: setInitializationError, clearError: clearInitializationError } = useRequestError(t)
  const result = ref<DCAResponse | null>(null)
  const resultContext = ref<SimulateDcaCommand | null>(null)
  let requestVersion = 0
  let requestController: AbortController | undefined
  const { marketData, fetchMarketIndicators, priceStale } = useDcaMarketContext({
    symbol: () => config.symbol,
    t,
    initialValue: createEmptyMarketData(),
  })
  const {
    roiChartCanvas,
    priceChartCanvas,
    investmentChartCanvas,
    chartFailed, renderCharts,
  } = useDcaCharts({
    theme,
    t,
    result,
    assetLabel: computed(() => resultContext.value?.symbol || ''),
  })

  const runSimulation = async () => {
    if (disposed) return
    if (!canRunSimulation.value) {
      setError(null, 'dca.invalidConfig')
      return
    }
    loading.value = true
    requestController?.abort(); requestController = undefined
    const request = ++requestVersion
    const current = () => !disposed && request === requestVersion
    const payload: SimulateDcaCommand = {
      symbol: config.symbol,
      amount: config.amount,
      start_date: config.start_date || undefined,
      investment_time: config.investment_time,
      timezone: config.timezone,
      strategy: config.strategy || undefined,
      strategy_params: config.strategy === 'standard' || config.strategy === 'value_averaging'
        ? {} : { ...config.strategy_params },
    }
    clearError()
    try {
      await ensureSymbolCatalogLoaded()
      if (!current()) return
      const controller = requestController = new AbortController()
      const response = await toolsApi.runSimulation(payload, controller.signal)
      if (!current()) return
      resultContext.value = payload
      result.value = {
        ...response,
        current_price: typeof response.current_price !== 'undefined'
          ? response.current_price
          : response.history?.[response.history.length - 1]?.price,
        total_days: response.history?.length ?? response.total_days,
      }
      renderCharts()
      void fetchMarketIndicators()
    } catch (error: unknown) {
      console.error('DCA Error:', error)
      if (current()) setError(error, 'dca.simFailed')
    } finally {
      if (request === requestVersion) { loading.value = false; requestController = undefined }
    }
  }

  watch(() => config.strategy, (nextStrategy) => {
    if (nextStrategy === 'ema_deviation') {
      if (!config.strategy_params.multiplier) config.strategy_params.multiplier = multiplierDefault.value
    } else if (['rsi_dynamic', 'fear_greed', 'ahr999'].includes(nextStrategy)) {
      config.strategy_params.multiplier = 1
    }
  })

  watch(timezone, (nextTimezone) => {
    config.timezone = nextTimezone
  })

  watch(() => config.timezone, (nextTimezone) => {
    if (nextTimezone && nextTimezone !== timezone.value) {
      setTimezone(nextTimezone)
    }
  })

  const rateAvailable = computed(() => fromDisplayAmount(1, 'USDT') !== null)
  const displayAmount = computed({
    get: () => config.amount === 0 ? '' : formatDisplayNumber(config.amount, 'USDT', 2),
    set: (value: number | string) => {
      const converted = fromDisplayAmount(value, 'USDT')
      if (rateAvailable.value) config.amount = converted ?? 0
    },
  })

  watch([() => config.symbol, marketReady], () => {
    if (isIndexSymbol(config.symbol) && ['ahr999', 'fear_greed'].includes(config.strategy)) {
      config.strategy = 'standard'
    }
    if (marketReady.value) void fetchMarketIndicators()
  })

  watch([theme, displayCurrency, locale, () => fromDisplayAmount(1, 'USDT')], () => {
    if (result.value) {
      renderCharts()
    }
  })

  const initialize = async () => {
    if (initializing.value || disposed) return
    initializing.value = true
    clearInitializationError()
    try {
    const [contractResponse] = await Promise.all([
      toolsApi.getContract(),
      ensureSymbolCatalogLoaded(),
    ])
    if (disposed) return
    strategyKeys.value = [...contractResponse.dca_strategies]
    multiplierDefault.value = contractResponse.dca_multiplier_default
    dcaMaxDays.value = contractResponse.dca_max_days
    const defaultConfig = createDefaultDcaConfig(contractResponse)
    defaultConfig.start_date = localIsoDateDaysAgo(365)
    const restoredConfig = pageSnapshot.hasStoredData
      ? normalizeDcaSnapshot(restoredSnapshot, { config: defaultConfig }, strategyKeys.value).config
      : defaultConfig
    if (!restoredConfig.start_date) restoredConfig.start_date = defaultConfig.start_date
    Object.assign(config, restoredConfig)
    config.timezone = timezone.value
    if (!snapshotStop) {
      snapshotStop = pageSnapshot.bind(
        config,
        () => buildDcaSnapshot(config, defaultConfig, strategyKeys.value),
      )
    }
    marketReady.value = true
    if (result.value) {
      renderCharts()
    }
    } catch (error) {
      if (!disposed) setInitializationError(error, 'dca.initializeFailed')
    } finally { initializing.value = false }
  }
  onMounted(() => { void initialize() })
  onActivated(() => { if (!marketReady.value && initializationError.value) void initialize() })

  onBeforeUnmount(() => {
    disposed = true
    requestController?.abort()
    snapshotStop?.()
    snapshotStop = null
  })

  const isPositiveRoi = computed(() => (result.value?.roi || 0) >= 0)
  const isIndexSelected = computed(() => isIndexSymbol(config.symbol))
  const dcaStartMin = computed(() => localIsoDateDaysAgo(dcaMaxDays.value))
  const dcaStartMax = todayLocalIsoDate()
  const canRunSimulation = computed(() => (
    marketReady.value
    && rateAvailable.value && Number(displayAmount.value) > 0
    && Boolean(config.symbol)
    && Number.isFinite(config.amount)
    && config.amount > 0
    && Boolean(config.investment_time)
    && Boolean(config.timezone)
    && Boolean(config.strategy)
    && (!config.start_date || (config.start_date >= dcaStartMin.value && config.start_date <= dcaStartMax))
    && (config.strategy === 'standard' || config.strategy === 'value_averaging' || (config.strategy_params.multiplier > 0 && config.strategy_params.multiplier <= 100))
  ))
  const sentimentClass = computed(() => ((marketData.sentiment || 0) >= 50
    ? 'text-[var(--ui-positiveInk)]'
    : 'text-[var(--ui-negativeInk)]'))

  return {
    config,
    initializing,
    initializationError,
    initialize,
    ready: marketReady,
    rateAvailable, loadCurrencyRates, loadingRates,
    displayAmount,
    loading,
    errorMessage,
    result,
    resultContext,
    marketData,
    priceStale,
    fetchMarketIndicators,
    roiChartCanvas,
    priceChartCanvas,
    investmentChartCanvas,
    chartFailed, renderCharts,
    runSimulation,
    isPositiveRoi,
    isIndexSelected,
    dcaStartMin,
    dcaStartMax,
    canRunSimulation,
    sentimentClass,
    displayCurrency,
    formatMoney,
  }
}

