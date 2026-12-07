import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { rememberPreferences } from '@/composables/rememberPreferences'

import type {
  BinanceWeb3HeatRankBoardsResponse,
  BinanceWeb3HeatRankItemResponse,
  BinanceWeb3HeatRankResponse,
  BinanceWeb3TokenAuditResponse,
  BinanceWeb3TokenDynamicResponse,
} from './contracts'
import { binanceWeb3Api } from './api'
import { web3HeatRankWarmSnapshot } from './web3MarketWarmSnapshot'
import {
  web3ApiChainId,
  type Web3HeatRankSortField,
  type Web3HeatRankSortState,
  type Web3TokenDialogState,
  WEB3_KLINE_INTERVALS,
} from './web3MarketShared'

const WEB3_HEAT_RANK_SIZE = 30

export function useWeb3HeatRankPanel(chainId: Ref<string>) {
  const { t } = useI18n()
  const web3HeatRankBoards = ref<Record<string, BinanceWeb3HeatRankResponse>>({})
  const web3Sort = ref<Web3HeatRankSortState>({ field: 'heat_score', direction: 'desc' })
  const web3Loading = ref(false)
  const web3ErrorKey = ref('')
  const web3Error = computed(() => (web3ErrorKey.value ? t(web3ErrorKey.value) : ''))
  const web3UpdatedAt = ref<string | null>(null)
  const web3Dialog = ref<Web3TokenDialogState>({ open: false, token: null })
  const web3DetailLoading = ref(false)
  const web3DetailErrorKey = ref('')
  const failedDetails = ref<string[]>([])
  const web3DetailError = computed(() => (web3DetailErrorKey.value ? t(web3DetailErrorKey.value, {
    sources: failedDetails.value.map(source => t('web3Rank.detailSources.' + source)).join(', '),
  }) : ''))
  const web3Dynamic = ref<BinanceWeb3TokenDynamicResponse | null>(null)
  const web3Audit = ref<BinanceWeb3TokenAuditResponse | null>(null)
  const web3KlineInterval = ref('15min')
  rememberPreferences('web3-market-rank', { web3Sort, web3KlineInterval }, {
    web3Sort: value => ['heat_score', 'percent_change_24h', 'market_cap', 'liquidity'].includes(value.field) && ['asc', 'desc'].includes(value.direction),
    web3KlineInterval: value => WEB3_KLINE_INTERVALS.includes(value),
  })
  let heatRankFetchState: { key: string; task: Promise<void> } | null = null
  let detailRequestId = 0
  let disposed = false

  const web3HeatRank = computed(() => (
    web3HeatRankBoards.value[web3HeatRankBoardKey(web3Sort.value.field, web3Sort.value.direction)]?.items || []
  ))

  const applyHeatRankPayload = (payload: Awaited<ReturnType<typeof binanceWeb3Api.getBinanceWeb3HeatRankBoards>>) => {
    web3HeatRankBoards.value = payload.boards || {}
  }

  const restoreHeatRankWarmSnapshot = () => {
    const payload = web3HeatRankWarmSnapshot.read(chainId.value, WEB3_HEAT_RANK_SIZE)
    if (payload) {
      applyHeatRankPayload(payload)
      web3ErrorKey.value = ''
      return true
    }
    return false
  }

  const heatRankRequestKey = () => `${chainId.value}:${WEB3_HEAT_RANK_SIZE}`

  const fetchWeb3HeatRank = async () => {
    const requestChainId = chainId.value
    const requestKey = heatRankRequestKey()
    if (heatRankFetchState?.key === requestKey) return heatRankFetchState.task
    let task!: Promise<void>
    task = (async () => {
      web3Loading.value = true
      web3ErrorKey.value = ''
      try {
        const response = await binanceWeb3Api.getBinanceWeb3HeatRankBoards({
          chain_id: web3ApiChainId(requestChainId),
          size: WEB3_HEAT_RANK_SIZE,
        })
        if (disposed || requestKey !== heatRankRequestKey()) return
        applyHeatRankPayload(response)
        web3UpdatedAt.value = new Date().toISOString()
        web3HeatRankWarmSnapshot.write(response, requestChainId, WEB3_HEAT_RANK_SIZE)
      } catch (requestError) {
        if (disposed || requestKey !== heatRankRequestKey()) return
        web3ErrorKey.value = web3HeatRank.value.length
          ? 'web3Rank.heatRankRefreshFailedWithCache'
          : 'web3Rank.heatRankLoadFailed'
        console.error('Failed to load Binance Web3 heat rank', requestError)
      } finally {
        if (heatRankFetchState?.key === requestKey && heatRankFetchState.task === task) {
          web3Loading.value = false
        }
      }
    })()
    heatRankFetchState = { key: requestKey, task }
    try {
      await task
    } finally {
      if (heatRankFetchState?.key === requestKey && heatRankFetchState.task === task) {
        heatRankFetchState = null
      }
    }
  }

  const loadWeb3TokenDetail = async () => {
    const requestId = ++detailRequestId
    const token = web3Dialog.value.token
    if (!web3Dialog.value.open || !token?.chain_id || !token?.contract_address || !token?.platform) return
    const { chain_id, contract_address, platform } = token
    web3DetailLoading.value = true
    web3DetailErrorKey.value = ''
    failedDetails.value = []
    const current = () => !disposed && requestId === detailRequestId && web3Dialog.value.open
    const part = async <T>(load: () => Promise<T>, apply: (value: T) => void) => {
      const value = await load()
      if (current()) apply(value)
    }
    try {
      const outcomes = await Promise.allSettled([
        part(() => binanceWeb3Api.getBinanceWeb3TokenDynamic({
          chain_id,
          contract_address,
        }), value => { web3Dynamic.value = value }),
        part(() => binanceWeb3Api.getBinanceWeb3TokenAudit({
          binance_chain_id: chain_id,
          contract_address,
        }), value => { web3Audit.value = value }),
      ])
      if (!current()) return
      failedDetails.value = ['market', 'audit'].filter((_, index) => outcomes[index]?.status === 'rejected')
      if (failedDetails.value.length) web3DetailErrorKey.value = failedDetails.value.length === 2
        ? 'web3Rank.tokenDetailLoadFailed' : 'web3Rank.tokenDetailPartialFailed'
    } finally {
      if (requestId === detailRequestId) web3DetailLoading.value = false
    }
  }

  const openWeb3Token = (token: BinanceWeb3HeatRankItemResponse) => {
    if (!token.chain_id || !token.contract_address) return
    if (web3Dialog.value.token?.contract_address !== token.contract_address || web3Dialog.value.token?.chain_id !== token.chain_id || web3Dialog.value.token?.platform !== token.platform) {
      web3Dynamic.value = null
      web3Audit.value = null

    }
    web3Dialog.value = { open: true, token }
    void loadWeb3TokenDetail()
  }

  const closeWeb3Token = () => {
    detailRequestId += 1
    web3DetailLoading.value = false
    web3Dialog.value = { open: false, token: null }
    web3Dynamic.value = null
    web3Audit.value = null

    web3DetailErrorKey.value = ''
  }

  const toggleWeb3Sort = (field: Web3HeatRankSortField) => {
    if (web3Sort.value.field === field) {
      web3Sort.value = {
        ...web3Sort.value,
        direction: web3Sort.value.direction === 'desc' ? 'asc' : 'desc',
      }
      return
    }
    web3Sort.value = { field, direction: 'desc' }
  }

  watch(chainId, () => {
    closeWeb3Token()
    if (!restoreHeatRankWarmSnapshot()) web3HeatRankBoards.value = {}
    void fetchWeb3HeatRank()
  })


  restoreHeatRankWarmSnapshot()
  onScopeDispose(() => { disposed = true; detailRequestId++ })

  return {
    web3HeatRank,
    web3Sort,
    web3Loading,
    web3Error,
    web3UpdatedAt,
    web3Dialog,
    web3Dynamic,
    web3Audit,
    web3DetailLoading,
    web3DetailError,
    retryWeb3TokenDetail: loadWeb3TokenDetail,
    web3KlineInterval,
    fetchWeb3HeatRank,
    toggleWeb3Sort,
    openWeb3Token,
    closeWeb3Token,
  }
}

const web3HeatRankBoardKey = (field: Web3HeatRankSortField, direction: Web3HeatRankSortState['direction']) => `${field}_${direction}`

