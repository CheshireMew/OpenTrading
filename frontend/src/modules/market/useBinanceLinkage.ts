import { computed, onActivated, onDeactivated, onMounted, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import { binanceMarketApi } from './api'
import { paperPositions, type Holding, type Linkage } from './binanceLinkage'

export function useMonitorPositions(refresh: Ref<number | undefined>) {
  const positions = shallowRef<Holding[]>([])
  const unavailable = ref(false)
  let active = true, generation = 0
  async function read() {
    if (!active || !refresh.value) return
    const current = ++generation
    try {
      const { paperStore } = await import('../personal/browserPaperStore')
      const rows = await paperStore.active()
      if (current === generation) {
        positions.value = paperPositions(rows)
        unavailable.value = false
      }
    } catch {
      if (current === generation) {
        unavailable.value = true
        positions.value = []
      }
    }
  }
  watch(refresh, read)
  onMounted(() => { window.addEventListener('focus', read) })
  onActivated(() => { if (!active) { active = true; void read() } })
  onDeactivated(() => { active = false; generation++ })
  onScopeDispose(() => { active = false; generation++; window.removeEventListener('focus', read) })
  return { positions, unavailable }
}

/** Separate from price and score polling. No request when the symbol set and
 * closed candle are unchanged, even if every ticker's price has changed. */
export function useBinanceLinkage(keys: Ref<string[]>, paused: Ref<boolean> = ref(false), clock?: Ref<number | undefined>,
  shapes: Ref<boolean> = ref(false)) {
  const items = shallowRef(new Map<string, Linkage>())
  const insufficient = shallowRef(new Set<string>())
  const failed = shallowRef(new Set<string>())
  const asOf = ref(0), pending = ref(false)
  const active = ref(true)
  const scope = computed(() => [...new Set(keys.value)].sort().join(','))
  const step = 300_000
  const period = computed(() => clock ? Math.floor((clock.value ?? 0) / step) : 0)
  let revision = 0, completedPeriod = -1
  watch([active, paused, scope, period, shapes], ([enabled, busy, names, , includeShapes], previous, cleanup) => {
    if (names !== previous?.[2] || includeShapes !== previous?.[4]) revision = 0
    if (!names) {
      items.value = new Map()
      insufficient.value = new Set()
      failed.value = new Set()
      pending.value = false
      asOf.value = 0
      return
    }
    if (!enabled || busy) return
    if (clock && revision && completedPeriod === period.value && !pending.value && !failed.value.size) return
    let cancelled = false, attempts = 0
    let timer: ReturnType<typeof setTimeout>
    cleanup(() => { cancelled = true; clearTimeout(timer) })
    const requested = [...new Set(keys.value)]
    async function poll() {
      try {
        attempts++
        const update = await binanceMarketApi.getBinanceMarketLinkage({ keys: requested, since: revision, shapes: includeShapes })
        if (cancelled) return
        if (update.items) {
          items.value = new Map(update.items.map(item => [item.key, item]))
          revision = update.revision
          asOf.value = update.as_of
          insufficient.value = new Set(update.insufficient)
        } else if (!update.pending && !update.revision) {
          items.value = new Map()
          insufficient.value = new Set(update.insufficient)
          asOf.value = 0
          revision = 0
        }
        failed.value = new Set(update.failed)
        pending.value = update.pending > 0
        if (!pending.value) completedPeriod = period.value
        if (pending.value || failed.value.size || !clock) {
          const retry = attempts < 3 ? 250 : 1000
          timer = setTimeout(poll, pending.value ? retry : failed.value.size ? 30_000 : step - Date.now() % step + 1000)
        }
      } catch {
        if (cancelled) return
        items.value = new Map()
        revision = 0
        asOf.value = 0
        failed.value = new Set(requested)
        pending.value = false
        timer = setTimeout(poll, 30_000)
      }
    }
    pending.value = true
    timer = setTimeout(poll, 100)
  }, { immediate: true, flush: 'post' })
  onActivated(() => { active.value = true })
  onDeactivated(() => { active.value = false })
  return { items, insufficient, failed, asOf, pending }
}
