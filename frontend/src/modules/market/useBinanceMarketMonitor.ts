import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { nextBoardSort } from './boardSort'
import type {
  AssetFilter, BinanceMarketRow, BinanceMarketSnapshot, MarketFilter, MarketSort, MarketSortField, MonitorMode,
} from './binanceMarketShared'
import { changeThreshold, compareNullableNumber, contractOnly, marketAlternates, matchesAsset, scoreSource, toItemKey, validChangeThreshold } from './binanceMarketShared'
import { useBinanceMarketPageResource } from './useBinanceMarketPageResource'
import { useBinanceMarketScores } from './useBinanceMarketScores'
import { useBinanceLinkage, useMonitorPositions } from './useBinanceLinkage'

export function useBinanceMarketMonitor(snapshot: BinanceMarketSnapshot) {
  const { t, locale } = useI18n()
  const translate = (key: string, params?: Record<string, string | number>) => String(t(key, params ?? {}))
  const minRisePct = ref(snapshot.chart?.minRisePct ?? changeThreshold.defaultValue)
  const riseEnabled = ref(snapshot.chart?.riseEnabled ?? true)
  const hideIlliquid = ref(snapshot.chart?.hideIlliquid ?? true)
  const mode = ref<MonitorMode>(snapshot.chart?.mode ?? 'all')
  const marketFilter = ref<MarketFilter>(snapshot.chart?.marketFilter ?? 'all')
  const assetFilter = ref<AssetFilter>(snapshot.chart?.assetFilter ?? 'crypto')
  const autoRefresh = ref(snapshot.autoRefresh)
  const showMetrics = ref(true)
  const sort = ref<MarketSort | null>(snapshot.ranking)
  const resource = useBinanceMarketPageResource(minRisePct, autoRefresh, locale, translate, ref(false))
  const { pairs } = resource
  const validThreshold = computed(() => validChangeThreshold(minRisePct.value))
  const threshold = computed(() => validThreshold.value ? minRisePct.value : null)
  const { scores, comparisons, oiChanges, unverified, pending, remaining, failed, priority } = useBinanceMarketScores(pairs, threshold, assetFilter)
  const eligible = (item: BinanceMarketRow) => threshold.value !== null && Math.abs(scoreSource(item).price_change_pct ?? 0) > threshold.value
  const error = computed(() => {
    if (riseEnabled.value && !validThreshold.value) return t('binanceMarket.invalidThreshold')
    if (failed.value) return t('binanceMarket.loadFailure', { labels: t('binanceMarket.tables.monitor') })
    return resource.error.value
  })
  const updatedAt = computed(() => pairs.value?.updated_at)
  const available = computed(() => {
    if (!pairs.value) return false
    const venue = marketFilter.value
    return venue === 'all' || !pairs.value.load_errors?.includes(`${venue}Listings`)
  })

  const magnitude = (row: BinanceMarketRow) => row.price_change_pct == null ? null : Math.abs(row.price_change_pct)
  // Derive membership and prices from the same listings snapshot.
  const rankedRows = computed(() => {
    const mapping = pairs.value?.contract_by_spot
    const listings = pairs.value?.items.filter(item => matchesAsset(item, assetFilter.value)
      && item.quote_asset === 'USDT' && item.symbol.endsWith('USDT')
      && !(item.market === 'spot' && mapping?.[item.symbol] && pairs.value?.load_errors?.includes('usdmListings'))) ?? []
    const alternates = marketAlternates(listings, mapping)
    return listings.map((item): BinanceMarketRow => ({
      ...item,
      ...alternates.get(toItemKey(item)),
      volumeUsdt: item.volume_usdt ?? item.quote_volume ?? undefined,
    })).sort((a, b) => compareNullableNumber(magnitude(a), magnitude(b), 'desc'))
  })

  // Apply each batch in place in the current ordering. Do not move a row
  // under the pointer just because its score arrived.
  const rows = computed(() => rankedRows.value.map(listing => {
    const source = scoreSource(listing)
    const key = toItemKey(source)
    const score = scores.get(key)
    const pair = {
      ...listing,
      oi_change_24h_pct: listing.market === 'usdm' ? oiChanges.get(listing.symbol) : undefined,
      unverified: unverified.value.has(key),
      low_volume: source.low_volume,
      coarse_tick: source.coarse_tick,
      frequent_gaps: source.frequent_gaps,
      turnover_comparison: comparisons.get(key) ?? source.turnover_comparison,
    }
    if (pair.low_volume || pair.coarse_tick || pair.turnover_comparison?.below_normal) return pair
    if (score === 'illiquid' || (score === undefined && pair.frequent_gaps)) return { ...pair, frequent_gaps: true }
    if (!eligible(pair)) return pair
    if (score === undefined) return { ...pair, scoreEligible: true }
    if (score === null) return { ...pair, monitor: undefined, scoreEligible: true, scoreUnavailable: true }
    const flipped = source.price_change_pct != null && (source.price_change_pct < 0) !== ((score.price_change_pct ?? 0) < 0)
    const monitor = source === listing ? score : { ...score, score_source_market: source.market }
    return { ...pair, frequent_gaps: false, monitor: flipped ? undefined : monitor, scoreEligible: true }
  }))

  const { positions, unavailable: positionsUnavailable } = useMonitorPositions(updatedAt)
  const pool = computed(() => {
    if (!updatedAt.value) return { keys: [], onlyFocus: false }
    const focus: string[] = [], others: string[] = []
    for (const item of rows.value) {
      if (!item.monitor || item.asset_class === 'tradfi' || item.unverified || scoreSource(item) !== item) continue
      const target = item.monitor.verdict === '优先关注' ? focus : others
      target.push(toItemKey(item))
    }
    const keys = [...positions.value.map(p => p.key), ...focus, ...others]
    const onlyFocus = focus.length > 1 && !others.length && positions.value.every(p => focus.includes(p.key))
    return { keys, onlyFocus }
  })
  const requestKeys = computed(() => pool.value.keys)
  // If the entire request is already the shortlist, reuse this response for both group views.
  const linkage = useBinanceLinkage(requestKeys, computed(() => pending.value && !failed.value), updatedAt,
    computed(() => pool.value.onlyFocus))
  const linkKey = (row: BinanceMarketRow) => toItemKey(scoreSource(row))
  const linkFor = (row: BinanceMarketRow) => row.monitor && row.asset_class !== 'tradfi' && !row.unverified
    ? linkage.items.value.get(linkKey(row)) : undefined

  const filteredItems = computed(() => {
    const filtered = rows.value.filter(item => {
      if (marketFilter.value === 'all' && item.market === 'spot' && item.alternate) return false
      if (marketFilter.value !== 'all' && item.market !== marketFilter.value) return false
      if (hideIlliquid.value && (item.low_volume || item.coarse_tick || item.unverified
        || item.turnover_comparison?.below_normal || item.frequent_gaps)) return false
      if (riseEnabled.value && validThreshold.value && !eligible(item)) return false
      if (mode.value === 'natural') return item.monitor?.structure_ok
      if (mode.value === 'momentum') return item.monitor?.momentum_ok
      if (mode.value === 'focus') return item.monitor?.verdict === '优先关注'
      return true
    })
    if (!sort.value) return filtered
    const { field, direction } = sort.value
    const key = field === 'quote_volume' ? 'volumeUsdt' : field
    const value = (row: BinanceMarketRow) => key === 'correlation' || key === 'beta' ? linkFor(row)?.[key] : row[key]
    return filtered.sort((a, b) => compareNullableNumber(value(a), value(b), direction)
      || compareNullableNumber(a.volumeUsdt, b.volumeUsdt, 'desc')
      || a.symbol.localeCompare(b.symbol))
  })

  // The five nearest in the whole market can exclude every other focus row.
  // Project the existing return matrix onto the shortlist, without including
  // the paper book or triggering a new analysis on search/sort/chart changes.
  const focusKeys = computed(() => mode.value !== 'focus' ? [] : filteredItems.value
    .filter(row => row.monitor && !row.unverified && row.asset_class !== 'tradfi').map(linkKey))
  const projectionKeys = computed(() => {
    const keys = focusKeys.value
    if (keys.length < 2) return []
    const include = new Set(keys)
    return requestKeys.value.some(k => !include.has(k)) ? keys : []
  })
  // As soon as this shortlist is ready, reuse its rows even when backfill
  // for lower-ranked symbols is still running.
  const awaitingFocus = computed(() => {
    if (pending.value) return true
    if (!linkage.pending.value) return false
    const closedAt = Math.floor((updatedAt.value ?? 0) / 300_000) * 300_000
    return linkage.asOf.value < closedAt || focusKeys.value.some(key =>
      !linkage.items.value.has(key) && !linkage.insufficient.value.has(key) && !linkage.failed.value.has(key))
  })
  const projection = useBinanceLinkage(projectionKeys, awaitingFocus, updatedAt, ref(true))
  const focusLinks = computed(() => projectionKeys.value.length ? projection.items.value : linkage.items.value)
  const focusPending = computed(() => awaitingFocus.value || projection.pending.value)
  const focusFailed = computed(() => projectionKeys.value.length ? projection.failed.value : linkage.failed.value)

  watch(assetFilter, filter => {
    if (filter === 'tradfi') marketFilter.value = 'all'
  }, { flush: 'sync' })
  watch(marketFilter, market => {
    if (market === 'spot' && sort.value && contractOnly(sort.value.field)) sort.value = null
  }, { immediate: true, flush: 'sync' })

  function toggleSort(field: MarketSortField) {
    const current = sort.value
    if (!current) sort.value = { field, direction: 'desc' }
    else if (current.field === field && current.direction === 'asc') sort.value = null
    else sort.value = nextBoardSort(current, field)
  }

  return {
    loading: resource.loading, error, available,
    minRisePct, riseEnabled, hideIlliquid, mode, marketFilter, assetFilter, autoRefresh, sort, toggleSort, showMetrics,
    scoresRemaining: remaining,
    unverifiedCount: computed(() => unverified.value.size),
    rows, filteredItems, updatedAt, scoresPending: pending, scorePriority: priority,
    linkage, linkFor, linkKey, positions, positionsUnavailable, focusLinks, focusPending, focusFailed, focusKeys,
    fetchData: resource.fetchData, startAutoRefresh: resource.startAutoRefresh,
    stopAutoRefresh: resource.stopAutoRefresh, resume: resource.resume,
  }
}
