import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowReactive, watch, type Ref } from 'vue'
import { apiGet } from '@/api/request'
import type { EquityFinancialResponse, EquityScreenRowResponse } from './contracts'
import { stepMs, type Frame, type Product } from './equityScreen'

// The public proxy allows a short burst and then five reads/second per visitor.
// Bound even warm-cache batches shared by the price, SEC and Pine views.
let nextSlot = -Infinity
async function pace(signal: AbortSignal) {
  const now = performance.now()
  nextSlot = Math.max(nextSlot, now - 2500) + 250
  if (nextSlot > now) await new Promise(resolve => setTimeout(resolve, nextSlot - now))
  signal.throwIfAborted()
}

export async function readScreen(keys: string[], timeframe: Frame, close: number | undefined, bars: boolean, signal: AbortSignal) {
  await pace(signal)
  return apiGet('get_equity_screen', {
    query: { symbols: keys.join(','), timeframe, close_time: close, bars }, timeout: 45000, signal,
  })
}

export function useEquityScanData(products: Ref<Product[]>, scoped: Ref<Product[]>, frame: Ref<Frame>, auto: Ref<boolean>) {
  const prices = shallowReactive(new Map<string, EquityScreenRowResponse>())
  const reports = shallowReactive(new Map<string, EquityFinancialResponse>())
  const close = ref<number>()
  const readingPrices = ref(false)
  const missing = computed(() => scoped.value.filter(item => !prices.has(item.chart_id)))
  const loading = computed(() => readingPrices.value && missing.value.length > 0)
  const priced = computed(() => scoped.value.length - missing.value.length)
  const failed = ref(false)
  const active = ref(false)
  let request: AbortController | undefined
  let reportRequest: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let day = ''
  function schedule() {
    clearTimeout(timer)
    if (!auto.value || !active.value || readingPrices.value || !scoped.value.length) return
    const delay = close.value ? close.value + stepMs[frame.value] + 5000 - Date.now() : 60000
    timer = setTimeout(reload, Math.max(15000, delay))
  }
  function reload() {
    request?.abort()
    readingPrices.value = false
    clearTimeout(timer)
    const today = new Date().toISOString().slice(0, 10)
    if (day !== today) {
      reportRequest?.abort()
      reports.clear()
      day = today
    }
    for (const [key, report] of reports) if (report.status === 'unavailable') reports.delete(key)
    prices.clear()
    close.value = undefined
    failed.value = false
    void fetchPrices()
  }
  async function fetchPrices() {
    if (readingPrices.value || !active.value || !missing.value.length) return
    const controller = request = new AbortController()
    const { signal } = controller
    const timeframe = frame.value
    readingPrices.value = true
    try {
      while (missing.value.length && !signal.aborted) {
        const keys = missing.value.slice(0, 16).map(item => item.chart_id)
        try {
          const response = await readScreen(keys, timeframe, close.value, false, signal)
          if (signal.aborted) return
          if (response.timeframe !== timeframe || (close.value && response.close_time !== close.value)) throw Error()
          close.value = response.close_time
          failed.value = false
          for (const row of response.items) prices.set(row.chart_id, row)
        } catch {
          if (signal.aborted) return
          failed.value = true
          if (!close.value) break
        }
        for (const key of keys) if (!prices.has(key)) prices.set(key, { chart_id: key, status: 'unavailable' })
      }
    } finally {
      if (!signal.aborted) {
        readingPrices.value = false
        schedule()
      }
    }
  }

  // Only download filings for companies remaining after price, search and watchlist filters.
  function useFinancials(tickers: Ref<string[]>) {
    const remaining = computed(() => tickers.value.filter(key => !reports.has(key)))
    let reading = false
    async function fetchNext() {
      if (reading || !active.value || !remaining.value.length) return
      reading = true
      const controller = reportRequest = new AbortController()
      try {
        while (active.value && remaining.value.length && !controller.signal.aborted) {
          const batch = remaining.value.slice(0, 3)
          try {
            await pace(controller.signal)
            const response = await apiGet('get_equity_financials', {
              query: { tickers: batch.join(',') }, timeout: 85000, signal: controller.signal,
            })
            if (controller.signal.aborted) return
            for (const row of response.items) reports.set(row.ticker, row)
          } catch {
            if (controller.signal.aborted) return
          }
          for (const key of batch) if (!reports.has(key)) reports.set(key, { ticker: key, status: 'unavailable' })
        }
      } finally {
        reading = false
        if (controller.signal.aborted && active.value) void fetchNext()
      }
    }
    watch([active, remaining], () => {
      if (!active.value || !remaining.value.length) reportRequest?.abort()
      else void fetchNext()
    })
    return remaining
  }

  function resume() {
    if (active.value || document.hidden) return
    active.value = true
    if (!close.value || (auto.value && Date.now() >= close.value + stepMs[frame.value] + 5000)) reload()
    else { void fetchPrices(); schedule() }
  }
  function pause() {
    active.value = false
    clearTimeout(timer)
    request?.abort()
    readingPrices.value = false
    reportRequest?.abort()
  }
  let visible = false
  function visibility() {
    if (document.hidden || !visible) pause()
    else resume()
  }
  function enter() { visible = true; visibility() }
  watch([products, frame], () => {
    if (active.value) reload()
    else close.value = undefined
  })
  watch(scoped, () => { void fetchPrices(); schedule() })
  watch(auto, schedule)
  onMounted(() => { enter(); document.addEventListener('visibilitychange', visibility) })
  onActivated(enter)
  onDeactivated(() => { visible = false; pause() })
  onBeforeUnmount(() => { pause(); document.removeEventListener('visibilitychange', visibility) })
  return { prices, priced, close, loading, active, failed, reports, reload, useFinancials }
}
