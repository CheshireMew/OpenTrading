import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { createPersistentPageSnapshot, PAGE_SNAPSHOT_KEYS } from '@/composables/pageSnapshot'
import { formatAdaptivePrice, formatCompactCurrency, formatSignedMetric } from '@/modules/format'
import type { BinanceBreakoutMonitorItemResponse } from './contracts'
import {
  changeThreshold,
  normalizeSnapshot,
  toItemKey,
  displaySymbol,
  formatScore,
  formatTime,
  sortDirectionIcon,
  valueTone,
  verdictTone,
  createDefaultSnapshot,
  type BinanceChartPeriod,
  type BinanceMarketSnapshot,
} from './binanceMarketShared'
import { useBinanceMarketMonitor } from './useBinanceMarketMonitor'
import { useBinanceSymbolChart } from './useBinanceSymbolChart'

export function useBinanceMarketPage() {
  const { t, locale } = useI18n()
  const pageSnapshot = createPersistentPageSnapshot(PAGE_SNAPSHOT_KEYS.binanceMarket, normalizeSnapshot, createDefaultSnapshot())
  const restoredSnapshot = pageSnapshot.initial
  const market = useBinanceMarketMonitor(restoredSnapshot)
  const chart = useBinanceSymbolChart(restoredSnapshot.chart)
  const chartTimeframe = ref<BinanceChartPeriod>(restoredSnapshot.chart?.timeframe ?? '5m')
  const query = ref(restoredSnapshot.chart?.query ?? '')

  const detailItem = computed(() => {
    const { open, market: venue, rawSymbol } = chart.chartDialog.value
    if (!open) return null
    const row = market.rows.value.find(item => item.market === venue && item.symbol === rawSymbol)
    if (!row?.monitor) return null
    const { monitor, ...pair } = row
    return { ...monitor, ...pair }
  })

  const formatMarketLabel = (item: Pick<BinanceBreakoutMonitorItemResponse, 'market'> | null | undefined) => {
    if (item?.market === 'spot') return t('binanceMarket.market.spot')
    if (item?.market === 'usdm') return t('binanceMarket.market.usdm')
    return t('binanceMarket.marketFallback')
  }

  const statusKeys: Record<string, string> = {
    '优先关注': 'binanceMarket.status.focus',
    '继续跟踪': 'binanceMarket.status.tracking',
    '只做观察': 'binanceMarket.status.watch',
    '数据不足': 'binanceMarket.status.insufficient',
    '继续上行': 'binanceMarket.status.advancing',
    '继续下行': 'binanceMarket.status.declining',
    '低位整理': 'binanceMarket.status.lowConsolidation',
    '触底反弹': 'binanceMarket.status.rebound',
    '高位蓄势': 'binanceMarket.status.consolidating',
    '冲高回撤': 'binanceMarket.status.pullback',
  }

  const reasonKeys: Record<string, string> = {
    '离低点不远，反弹较小': 'binanceMarket.reasons.nearLow',
    '价格仍在区间下沿': 'binanceMarket.reasons.weakRange',
    '短线跌势均匀': 'binanceMarket.reasons.evenDecline',
    '5 分钟仍在均线下方': 'binanceMarket.reasons.belowEma5m',
    '15 分钟仍在均线下方': 'binanceMarket.reasons.belowEma15m',
    '最近 1 小时还在续跌': 'binanceMarket.reasons.hourFalling',
    '离高点不远，回撤不深': 'binanceMarket.reasons.nearHigh',
    '价格仍压在强势区间上沿': 'binanceMarket.reasons.strongRange',
    '短线节奏均匀，不是单根硬拉': 'binanceMarket.reasons.evenPace',
    '5 分钟仍站在均线之上': 'binanceMarket.reasons.aboveEma5m',
    '15 分钟仍站在均线之上': 'binanceMarket.reasons.aboveEma15m',
    '1 小时趋势还没掉头': 'binanceMarket.reasons.hourTrend',
    '最近 1 小时还在续涨': 'binanceMarket.reasons.hourRising',
    '短周期数据暂时不足': 'binanceMarket.reasons.insufficientShortCycle',
  }

  const translateKnownValue = (value: string | null | undefined, keys: Record<string, string>) => {
    if (!value) return '--'
    const key = keys[value]
    return key ? t(key) : value
  }

  onMounted(async () => {
    await market.fetchData()
    if (routeActive) market.startAutoRefresh()
  })

  let routeActive = true
  onActivated(() => {
    routeActive = true
    if (!chart.chartDialog.value.open) {
      query.value = ''
      market.mode.value = 'all'
      market.marketFilter.value = 'all'
      market.minRisePct.value = changeThreshold.defaultValue
      market.riseEnabled.value = true
      market.hideIlliquid.value = true
      market.showMetrics.value = true
    }
    market.resume()
  })
  onDeactivated(() => { routeActive = false; market.stopAutoRefresh() })

  onUnmounted(() => {
    market.stopAutoRefresh()
  })

  // A chart can load before its row is ranked, or remain open after the
  // symbol has fallen below the filter. Restore the exact venue directly.
  const snapshot = computed<BinanceMarketSnapshot>(() => ({
    autoRefresh: market.autoRefresh.value,
    ranking: market.sort.value,
    chart: chart.chartDialog.value.open ? {
      symbol: chart.chartSymbol.value, market: chart.chartDialog.value.market,
      selectionKey: chart.chartDialog.value.selectionKey,
      timeframe: chartTimeframe.value, detailsOpen: chart.detailsOpen.value,
      query: query.value, mode: market.mode.value,
      marketFilter: market.marketFilter.value, assetFilter: market.assetFilter.value,
      minRisePct: market.minRisePct.value, riseEnabled: market.riseEnabled.value,
      hideIlliquid: market.hideIlliquid.value,
    } : null,
  }))
  pageSnapshot.bind(snapshot, () => snapshot.value)

  return {
    loading: market.loading,
    available: market.available,
    error: market.error,
    minRisePct: market.minRisePct,
    riseEnabled: market.riseEnabled,
    hideIlliquid: market.hideIlliquid,
    mode: market.mode,
    marketFilter: market.marketFilter,
    assetFilter: market.assetFilter,
    autoRefresh: market.autoRefresh,
    updatedAt: market.updatedAt,
    filteredItems: market.filteredItems,
    rows: market.rows,
    linkage: market.linkage,
    focusLinks: market.focusLinks,
    focusPending: market.focusPending,
    focusFailed: market.focusFailed,
    focusKeys: market.focusKeys,
    linkKey: market.linkKey,
    linkFor: market.linkFor,
    positions: market.positions,
    positionsUnavailable: market.positionsUnavailable,
    showMetrics: market.showMetrics,
    scoresRemaining: market.scoresRemaining,
    unverifiedCount: market.unverifiedCount,
    scoresPending: market.scoresPending,
    scorePriority: market.scorePriority,
    sort: market.sort,
    toggleSort: market.toggleSort,
    detailItem,
    fetchData: market.fetchData,
    chartDialog: chart.chartDialog,
    chartTimeframe,
    query,
    chartSymbol: chart.chartSymbol,
    chartTitle: chart.chartTitle,
    chartMarketLabel: chart.chartMarketLabel,
    detailsOpen: chart.detailsOpen,
    contractDetail: chart.contractDetail,
    contractDetailLoading: chart.contractDetailLoading,
    contractDetailError: chart.contractDetailError,
    openChart: chart.openChart,
    closeChart: chart.closeChart,
    formatSigned: (value: number | null | undefined, digits?: number, suffix?: string, withSign?: boolean) =>
      value == null ? '--' : formatSignedMetric(value, digits, suffix, withSign),
    formatScore,
    formatTime: (value: number | null | undefined) => formatTime(value, locale.value),
    formatPrice: (value: number | null | undefined) => value == null ? '--' : formatAdaptivePrice(value, 'USDT', '--'),
    formatCompact: (value: number | null | undefined) => value == null ? '--' : formatCompactCurrency(value, 'USDT'),
    displaySymbol,
    formatMarketLabel,
    formatVerdict: (value: string | null | undefined) => translateKnownValue(value, statusKeys),
    formatFollowStatus: (value: string | null | undefined) => translateKnownValue(value, statusKeys),
    formatReason: (value: string | null | undefined) => translateKnownValue(value, reasonKeys),
    sortDirectionIcon,
    valueTone,
    verdictTone,
    toItemKey,
  }
}

