import { onActivated, onDeactivated, onScopeDispose, ref, shallowReactive, shallowRef, watch, type Ref } from 'vue'
import { binanceMarketApi } from './api'
import { matchesAsset, toItemKey, type AssetFilter } from './binanceMarketShared'
import type { BinanceBreakoutMonitorItemResponse, BinanceMarketPairsResponse, BinanceTurnoverComparisonResponse } from './contracts'

export function useBinanceMarketScores(
  pairs: Ref<BinanceMarketPairsResponse | null>, threshold: Ref<number | null>, assetFilter: Ref<AssetFilter>,
) {
  const scores = shallowReactive(new Map<string, BinanceBreakoutMonitorItemResponse | 'illiquid' | null>())
  const comparisons = shallowReactive(new Map<string, BinanceTurnoverComparisonResponse>())
  const oiChanges = shallowReactive(new Map<string, number>())
  const unverified = shallowRef(new Set<string>())
  let oiPending = false
  const priority = ref('')
  const viewId = Math.random().toString(36).slice(2)
  const pending = ref(false)
  const remaining = ref(0)
  const failed = ref(false)
  let revision = 0
  let generation = 0
  let prioritize = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let reading = false
  let active = true

  async function read() {
    const listings = pairs.value
    if (!active || reading || !listings?.items.length || threshold.value === null) return
    const current = generation
    const requestedPriority = priority.value
    clearTimeout(timer)
    reading = true
    try {
      const update = await binanceMarketApi.getBinanceMarketScores({
        since: revision, min_change_pct: threshold.value, view_id: viewId, asset_class: assetFilter.value,
        priority: prioritize ? requestedPriority : undefined,
      })
      if (!active || current !== generation) return
      prioritize = priority.value !== requestedPriority
      if (update.reset) {
        scores.clear()
        comparisons.clear()
      }
      oiPending = Boolean(update.oi_pending)
      const changes = update.oi_changes ?? {}
      for (const symbol of oiChanges.keys()) if (!(symbol in changes)) oiChanges.delete(symbol)
      for (const [symbol, change] of Object.entries(changes)) oiChanges.set(symbol, change)
      if (update.unverified?.length || unverified.value.size) {
        unverified.value = new Set(update.unverified)
        for (const key of unverified.value) scores.delete(key)
      }
      for (const [key, comparison] of Object.entries(update.turnover_comparisons ?? {})) {
        comparisons.set(key, comparison)
        if (comparison.below_normal) scores.delete(key)
      }
      for (const item of update.items) scores.set(toItemKey(item), item)
      for (const key of update.unavailable) scores.set(key, null)
      for (const key of update.illiquid ?? []) scores.set(key, 'illiquid')
      revision = update.revision
      remaining.value = update.pending
      pending.value = update.pending > 0
      failed.value = false
    } catch {
      if (active && current === generation) failed.value = true
    } finally {
      reading = false
      if (active && current !== generation) void read()
      else if (active && (failed.value || pending.value || oiPending || unverified.value.size)) {
        const delay = pending.value ? (prioritize ? 75 : scores.size < 20 ? 125 : 400) : 500
        timer = setTimeout(read, failed.value || (!pending.value && !oiPending) ? 10_000 : delay)
      }
    }
  }

  watch(priority, () => {
    if (!pending.value || !active) return
    prioritize = true
    if (!reading) {
      clearTimeout(timer)
      timer = setTimeout(read, 75)
    }
  }, { flush: 'pre' })
  watch([pairs, threshold, assetFilter], ([response, limit, asset], [previous, oldLimit, oldAsset]) => {
    const changed = limit !== oldLimit || asset !== oldAsset
    if (response !== previous) comparisons.clear()
    generation++
    prioritize = true
    clearTimeout(timer)
    if (changed) {
      revision = 0
      remaining.value = 0
      unverified.value = new Set()
    }
    if (limit === null) {
      pending.value = false
      return
    }
    const sources = response?.items.filter(item => item.market !== 'spot' || !response.contract_by_spot?.[item.symbol])
    const listed = new Set(sources?.map(toItemKey))
    if (!response?.load_errors?.some(label => label.endsWith('Listings'))) {
      for (const key of scores.keys()) if (!listed.has(key)) scores.delete(key)
    }
    pending.value = Boolean(sources?.some(item => matchesAsset(item, asset) && !item.low_volume
      && !item.coarse_tick && Math.abs(item.price_change_pct ?? 0) > limit))
    if (!active) return
    if (response !== previous || asset !== oldAsset) void read()
    else timer = setTimeout(read, 180)
  }, { flush: 'post' })
  const stop = () => { active = false; generation++; clearTimeout(timer) }
  onActivated(() => {
    if (active) return
    active = true
    void read()
  })
  onDeactivated(stop)
  onScopeDispose(stop)
  return { scores, comparisons, oiChanges, unverified, pending, remaining, failed, priority }
}
