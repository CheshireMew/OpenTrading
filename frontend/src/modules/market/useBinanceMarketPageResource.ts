import { computed, ref, shallowRef, watch, onScopeDispose, type Ref } from 'vue'

import { binanceMarketApi } from './api'
import { binanceMarketWarmSnapshot } from './binanceMarketWarmSnapshot'
import { EMPTY_RESPONSE, validChangeThreshold } from './binanceMarketShared'
import type {
  BinanceBreakoutMonitorResponse,
  BinanceContractBoardResponse,
  BinanceMarketPageResponse,
  BinanceMarketPairsResponse,
  BinanceTickerStatsResponse,
} from './contracts'


const MARKET_PAGE_QUOTE_ASSET = 'USDT'
const LOAD_ERROR_LABEL_KEYS: Record<string, string> = {
  bStocks: 'binanceMarket.loadErrorLabels.bStocks',
  spotListings: 'binanceMarket.loadErrorLabels.spotListings',
  usdmListings: 'binanceMarket.loadErrorLabels.usdmListings',
  spotTicker: 'binanceMarket.loadErrorLabels.spotTicker',
  contractTicker: 'binanceMarket.loadErrorLabels.contractTicker',
  contractFunding: 'binanceMarket.loadErrorLabels.contractFunding',
  monitor: 'binanceMarket.tables.monitor',
}

type Translate = (key: string, params?: Record<string, string | number>) => string
const missingMarket = (errors: string[] = []) => errors.some(label => label.endsWith('Listings') || label.endsWith('Ticker'))

export const useBinanceMarketPageResource = (
  minRisePct: Ref<number>,
  autoRefresh: Ref<boolean>,
  locale: Ref<string>,
  translate: Translate,
  boardsEnabled: Ref<boolean> = ref(true),
) => {
  const loading = ref(false)
  const pairs = shallowRef<BinanceMarketPairsResponse | null>(null)
  const pairsLoading = ref(false)
  const pairsFailed = ref(false)
  const retainedErrors = shallowRef<string[]>([])
  const errorState = ref<{ key: string; labels?: string[] } | null>(null)
  const error = computed(() => {
    if (pairsFailed.value) return translate(pairs.value ? 'binanceMarket.refreshFailedWithCache' : 'binanceMarket.monitorLoadFailed')
    const failures = pairs.value?.load_errors
    const failure = retainedErrors.value.length
      ? { key: 'binanceMarket.loadFailureWithCache', labels: retainedErrors.value }
      : failures?.length ? { key: 'binanceMarket.loadFailure', labels: failures } : errorState.value
    if (!failure) return ''
    const labels = failure.labels?.map(label => LOAD_ERROR_LABEL_KEYS[label]
      ? translate(LOAD_ERROR_LABEL_KEYS[label]) : label).join(locale.value === 'zh-CN' ? '、' : ', ')
    return translate(failure.key, labels ? { labels } : undefined)
  })
  const emptyMonitor = () => ({ ...EMPTY_RESPONSE, min_rise_pct: minRisePct.value })
  const monitor = ref<BinanceBreakoutMonitorResponse>(emptyMonitor())
  const spotBoards = ref<Record<string, BinanceTickerStatsResponse>>({})
  const contractBoards = ref<Record<string, BinanceContractBoardResponse>>({})
  const monitorAvailable = ref(false), spotAvailable = ref(false), contractAvailable = ref(false)
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let pairsRetryTimer: ReturnType<typeof setTimeout> | null = null
  let pendingRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let thresholdTimer: ReturnType<typeof setTimeout> | null = null
  let fetchState: { key: string; task: Promise<void> } | null = null
  let disposed = false
  let stopped = false
  let generation = 0
  let lastLoadedAt = 0
  let pairsLoadedAt = 0
  let pairsTask: Promise<void> | null = null
  let snapshotPending = false

  // Signal calculation can take several polls. Only refresh the full listings
  // on entry, explicit refresh and the regular market timer.
  const fetchPairs = () => {
    if (pairsTask) return pairsTask
    if (pairsRetryTimer) clearTimeout(pairsRetryTimer)
    pairsRetryTimer = null
    pairsLoading.value = true
    pairsTask = binanceMarketApi.getBinanceMarketPairs().then(response => {
      if (disposed) return
      const errors = response.load_errors ?? []
      // Keep the last coherent market membership and its prices together.
      // Replacing them with a spot-only snapshot can silently drop contracts.
      if (missingMarket(errors) && pairs.value && !missingMarket(pairs.value.load_errors)) {
        retainedErrors.value = errors
        pairsFailed.value = false
        return
      }
      retainedErrors.value = []
      pairsFailed.value = errors.includes('spotListings') && errors.includes('usdmListings')
      if (pairsFailed.value) return
      pairs.value = response
      pairsLoadedAt = Date.now()
    }).catch(() => {
      if (!disposed) pairsFailed.value = true
    }).finally(() => {
      pairsTask = null
      if (!disposed) pairsLoading.value = false
      if (!disposed && !stopped && autoRefresh.value && (pairsFailed.value || retainedErrors.value.length || pairs.value?.load_errors?.length)) {
        pairsRetryTimer = setTimeout(() => { void fetchPairs() }, 10_000)
      }
    })
    return pairsTask
  }

  const applyPayload = (payload: BinanceMarketPageResponse) => {
    const failures = payload.load_errors || []
    const hasRows = (boards: typeof payload.spot_boards | typeof payload.contract_boards) => Object.values(boards || {}).some(board => board.items?.length)
    const boardsReady = payload.refresh_status?.boards_ready ?? true
    spotAvailable.value = hasRows(payload.spot_boards) || (boardsReady && !failures.includes('现货榜单') && Object.keys(payload.spot_boards || {}).length > 0)
    contractAvailable.value = hasRows(payload.contract_boards) || (boardsReady && !failures.some(label => label.startsWith('U本位')) && Object.keys(payload.contract_boards || {}).length > 0)
    monitorAvailable.value = Boolean(payload.monitor?.items?.length) || (Boolean(payload.monitor?.updated_at)
      && (payload.refresh_status?.monitor_ready ?? true) && (payload.refresh_status?.snapshot_ready ?? !failures.length))
    monitor.value = payload.monitor || emptyMonitor()
    spotBoards.value = payload.spot_boards || {}
    contractBoards.value = payload.contract_boards || {}
    errorState.value = failures.length ? { key: 'binanceMarket.loadFailure', labels: ['monitor'] } : null
  }

  const requestKey = () => `${minRisePct.value}:${MARKET_PAGE_QUOTE_ASSET}`

  const schedulePendingRefresh = (payload: BinanceMarketPageResponse) => {
    if (pendingRefreshTimer) clearTimeout(pendingRefreshTimer)
    pendingRefreshTimer = null
    const status = payload.refresh_status
    if (disposed || stopped || !boardsEnabled.value || !status || status.monitor_ready) return
    pendingRefreshTimer = setTimeout(() => {
      pendingRefreshTimer = null
      void fetchAnalysis()
    }, status.refreshing ? 2500 : 5000)
  }

  const restoreWarmSnapshot = () => {
    if (!boardsEnabled.value) return
    const payload = binanceMarketWarmSnapshot.read(minRisePct.value, MARKET_PAGE_QUOTE_ASSET)
    if (payload && payload.monitor?.min_rise_pct === minRisePct.value) applyPayload(payload)
  }

  const fetchAnalysis = async () => {
    if (disposed || !boardsEnabled.value || !validChangeThreshold(minRisePct.value)) return
    const current = generation
    const requestedRise = minRisePct.value
    const key = requestKey()
    if (fetchState?.key === key) return fetchState.task
    let task!: Promise<void>
    task = (async () => {
      loading.value = true
      errorState.value = null
      try {
        const response = await binanceMarketApi.getBinanceMarketPage({
          min_rise_pct: requestedRise,
          quote_asset: MARKET_PAGE_QUOTE_ASSET,
        })
        if (disposed || current !== generation || key !== requestKey()) return
        if (response.monitor?.min_rise_pct != null && response.monitor.min_rise_pct !== requestedRise) {
          throw new Error('Unexpected market threshold')
        }
        applyPayload(response)
        snapshotPending = response.refresh_status?.monitor_ready === false
        lastLoadedAt = Date.now()
        schedulePendingRefresh(response)
        binanceMarketWarmSnapshot.write(response, requestedRise, MARKET_PAGE_QUOTE_ASSET)
      } catch (requestError) {
        if (disposed || current !== generation || key !== requestKey()) return
        errorState.value = { key: 'binanceMarket.loadFailure', labels: ['monitor'] }
        console.error('Failed to load Binance market page', requestError)
      } finally {
        if (!disposed && current === generation && fetchState?.key === key && fetchState.task === task) loading.value = false
      }
    })()
    fetchState = { key, task }
    try {
      await task
    } finally {
      if (fetchState?.key === key && fetchState.task === task) fetchState = null
    }
  }

  const fetchData = async () => {
    if (!disposed) await Promise.all([fetchPairs(), fetchAnalysis()])
  }

  const startAutoRefresh = () => {
    if (disposed) return
    stopped = false
    if (pairsRetryTimer) clearTimeout(pairsRetryTimer)
    pairsRetryTimer = null
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = null
    if (!autoRefresh.value) return
    // Refresh quotes just after each minute, including every five-minute close.
    refreshTimer = setTimeout(() => {
      if (disposed || stopped || !autoRefresh.value) return
      void fetchData()
      startAutoRefresh()
    }, 60_000 - (Date.now() - 2000) % 60_000)
  }

  const stopAutoRefresh = () => {
    stopped = true
    if (pairsRetryTimer) clearTimeout(pairsRetryTimer)
    pairsRetryTimer = null
    if (refreshTimer) clearTimeout(refreshTimer)
    if (thresholdTimer) clearTimeout(thresholdTimer)
    if (pendingRefreshTimer) clearTimeout(pendingRefreshTimer)
    refreshTimer = null
    thresholdTimer = null
    pendingRefreshTimer = null
  }
  const resume = () => {
    if (disposed) return
    startAutoRefresh()
    const now = Date.now()
    if (!pairsLoadedAt || pairsFailed.value || retainedErrors.value.length || pairs.value?.load_errors?.length || now - pairsLoadedAt >= 60_000
      || Math.floor(pairsLoadedAt / 300_000) !== Math.floor(now / 300_000)) void fetchPairs()
    if (!lastLoadedAt || snapshotPending || Date.now() - lastLoadedAt >= 60_000) void fetchAnalysis()
  }
  onScopeDispose(() => { disposed = true; generation++; fetchState = null; loading.value = false; stopAutoRefresh() })

  watch(autoRefresh, startAutoRefresh)
  watch(boardsEnabled, enabled => {
    if (!enabled) {
      if (pendingRefreshTimer) clearTimeout(pendingRefreshTimer)
      errorState.value = null
    } else if (!stopped && (!lastLoadedAt || snapshotPending || Date.now() - lastLoadedAt >= 60_000)) {
      void fetchAnalysis()
    }
  })
  watch(minRisePct, () => {
    if (!boardsEnabled.value) return
    // An old response or delayed refresh belongs to the previous filter.
    generation++
    fetchState = null
    if (pendingRefreshTimer) clearTimeout(pendingRefreshTimer)
    if (thresholdTimer) clearTimeout(thresholdTimer)
    lastLoadedAt = 0
    snapshotPending = false
    errorState.value = null
    monitor.value = emptyMonitor()
    monitorAvailable.value = false
    loading.value = false
    if (!validChangeThreshold(minRisePct.value)) { errorState.value = { key: 'binanceMarket.invalidThreshold' }; return }
    restoreWarmSnapshot()
    if (stopped) return
    loading.value = true
    thresholdTimer = setTimeout(() => { thresholdTimer = null; void fetchAnalysis() }, 350)
  }, { flush: 'sync' })
  restoreWarmSnapshot()

  return {
    loading: computed(() => pairsLoading.value || loading.value),
    pairs,
    monitorAvailable, spotAvailable, contractAvailable,
    error,
    monitor,
    spotBoards,
    contractBoards,
    fetchData,
    startAutoRefresh,
    stopAutoRefresh,
    resume,
  }
}
