import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue'

import type { BitcoinHalvingResponse, OhlcvPointResponse } from './contracts'
import { marketHistoryApi } from './api'
import { usePriceHistoryStore } from './priceHistoryStore'


export const HALVING_PRICE_SYMBOL = 'BTC/USDT'
export const HALVING_PRICE_TIMEFRAME = '1d'
export const HALVING_HISTORY_START_DATE = '2010-07-01'
const CURRENT_PRICE_REFRESH_INTERVAL_MS = 15_000
const HALVING_REFRESH_INTERVAL_MS = 30 * 60 * 1000

export const useHalvingMarketData = (translate: (key: string) => string) => {
  const store = usePriceHistoryStore()
  const currentPrice = ref<number | null>(null)
  const currentPriceError = ref('')
  const currentPriceUpdatedAt = ref<string | null>(null)
  let refreshTimer: number | null = null
  let refreshPending = false
  let currentPriceLoadedAt = 0
  const halvingEstimate = ref<BitcoinHalvingResponse | null>(null)
  const halvingEstimateFailed = ref(false)
  let halvingEstimateLoadedAt = 0
  let halvingTimer: number | null = null
  let halvingRequest: AbortController | null = null

  const historyResponse = computed(() => store.readPriceHistory(
    HALVING_PRICE_SYMBOL,
    HALVING_PRICE_TIMEFRAME,
    HALVING_HISTORY_START_DATE,
  ))
  const historyData = computed<OhlcvPointResponse[]>(() => (
    (historyResponse.value?.items || []).filter((row) => row.close > 0)
  ))
  const historyError = computed(() => {
    const key = store.getPriceHistoryError(
      HALVING_PRICE_SYMBOL,
      HALVING_PRICE_TIMEFRAME,
      HALVING_HISTORY_START_DATE,
    )
    if (key) return translate(key)
    return historyResponse.value?.coverage?.complete === false ? translate('halving.historyIncomplete') : ''
  })
  const error = computed(() => historyError.value || (currentPriceError.value ? translate(currentPriceError.value) : ''))
  const loading = computed(() => (
    store.isPriceHistoryLoading(HALVING_PRICE_SYMBOL, HALVING_PRICE_TIMEFRAME, HALVING_HISTORY_START_DATE)
    || (!historyResponse.value && !error.value)
  ))

  const refreshCurrentPrice = async () => {
    if (refreshPending) return
    refreshPending = true
    try {
      const response = await marketHistoryApi.getCurrentPrice({
        symbol: HALVING_PRICE_SYMBOL,
        timeframe: HALVING_PRICE_TIMEFRAME,
      })
      const price = Number(response?.current_price)
      if (response?.status === 'fresh' && Number.isFinite(price) && price > 0) {
        currentPrice.value = price
        currentPriceError.value = ''
        currentPriceUpdatedAt.value = response.timestamp || new Date().toISOString()
        currentPriceLoadedAt = Date.now()
      } else {
        currentPriceError.value = 'halving.currentPriceLoadFailed'
      }
    } catch (requestError) {
      console.error('Refresh halving current price failed', requestError)
      currentPriceError.value = 'halving.currentPriceLoadFailed'
    } finally { refreshPending = false }
  }

  const refreshHalvingEstimate = async () => {
    if (halvingRequest) return
    const controller = new AbortController()
    halvingRequest = controller
    try {
      const estimate = await marketHistoryApi.getBitcoinHalving(controller.signal)
      if (!controller.signal.aborted) {
        halvingEstimate.value = estimate
        halvingEstimateFailed.value = false
        halvingEstimateLoadedAt = Date.now()
      }
    } catch {
      if (!controller.signal.aborted) halvingEstimateFailed.value = true
    } finally {
      halvingRequest = null
    }
  }

  const fetchHistory = async (force = false) => {
    try {
      const response = await store.getPriceHistory(
        HALVING_PRICE_SYMBOL,
        HALVING_PRICE_TIMEFRAME,
        HALVING_HISTORY_START_DATE,
        { force },
      )
      const history = (response?.items || []).filter((row) => row.close > 0)
      if (currentPrice.value === null && history.length) {
        currentPrice.value = Number(history[history.length - 1]?.close || 0)
        currentPriceUpdatedAt.value = new Date(history[history.length - 1].timestamp).toISOString()
      }
    } catch (requestError) {
      console.error('Fetch halving history failed', requestError)
    }
  }

  const stopRefresh = () => {
    if (refreshTimer !== null) window.clearInterval(refreshTimer)
    refreshTimer = null
    if (halvingTimer !== null) window.clearInterval(halvingTimer)
    halvingTimer = null
  }

  const startRefresh = () => {
    if (refreshTimer !== null) window.clearInterval(refreshTimer)
    if (halvingTimer !== null) window.clearInterval(halvingTimer)
    halvingTimer = window.setInterval(refreshHalvingEstimate, HALVING_REFRESH_INTERVAL_MS)
    refreshTimer = window.setInterval(() => { void refreshCurrentPrice() }, CURRENT_PRICE_REFRESH_INTERVAL_MS)
  }
  onMounted(() => {
    void Promise.all([fetchHistory(), refreshCurrentPrice(), refreshHalvingEstimate()])
    startRefresh()
  })
  onActivated(() => {
    startRefresh()
    if (Date.now() - currentPriceLoadedAt >= CURRENT_PRICE_REFRESH_INTERVAL_MS) void refreshCurrentPrice()
    if (Date.now() - halvingEstimateLoadedAt >= HALVING_REFRESH_INTERVAL_MS) void refreshHalvingEstimate()
  })
  onDeactivated(stopRefresh)
  onBeforeUnmount(() => { stopRefresh(); halvingRequest?.abort() })

  const retry = () => Promise.all([fetchHistory(true), refreshCurrentPrice(), refreshHalvingEstimate()])

  return {
    currentPrice, currentPriceUpdatedAt, historyData, loading, error, retry, halvingEstimate, halvingEstimateFailed,
  }
}
