import { shallowRef, type ShallowRef } from 'vue'
import { registerNativeIndicator } from '@luxalgo/vela/plugin'
import type { DataControl, InputValue, NativeIndicatorContext, OHLCV, SeriesPoint, VisibleRange } from '@luxalgo/vela'
import { chartApi } from './api'
import { fromVela, timeframes, type OpenTradingProvider } from './provider'
import { periodEnd } from './replayModel'

export const COMPARISON_TYPE = 'opentrading-comparison'
export const COMPARISON_COLORS = ['#3786ff', '#c47b10', '#9b6dff', '#168d82', '#e85d75', '#1395a5', '#af57cf', '#958000']
export function nextComparisonColor(colors: Iterable<string>) {
  const used = new Set([...colors].map(color => color.toLowerCase()))
  const preset = COMPARISON_COLORS.find(color => !used.has(color))
  if (preset) return preset
  for (let index = 0; ; index++) {
    const hue = index * 137.508 % 360
    const channel = (n: number) => {
      const k = (n + hue / 30) % 12
      return Math.round((.46 - .3 * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255).toString(16).padStart(2, '0')
    }
    const color = '#' + channel(0) + channel(8) + channel(4)
    if (!used.has(color)) return color
  }
}
export type ComparisonState = { status: 'loading' | 'ready' | 'empty' | 'error' | 'same'; error?: string; change?: number; price?: number }
type Runtime = { state: ShallowRef<Record<string, ComparisonState>>; paused: boolean; replayTime?: () => number | undefined; visibleRange?: () => VisibleRange | null; actions: Map<string, { refresh: () => void; activity: () => void }> }
const runtimes = new WeakMap<DataControl, Runtime>()
export function comparisonRuntime(data: DataControl): Runtime {
  let runtime = runtimes.get(data)
  if (!runtime) { runtime = { state: shallowRef({}), paused: false, actions: new Map() }; runtimes.set(data, runtime) }
  return runtime
}

/** Align by timestamp, preserving missing candles rather than joining unrelated bars. */
export function comparisonPoints(main: readonly OHLCV[], other: readonly OHLCV[], from?: number) {
  const values = new Map(other.filter(bar => Number.isFinite(bar.close) && bar.close > 0).map(bar => [bar.time, bar.close]))
  let anchor = 0
  while (anchor + 1 < main.length && main[anchor + 1]!.time <= (from ?? main[0]!.time)) anchor++
  // An instrument may start later than the main chart. Rebase at their first
  // common candle, and leave the preceding history blank.
  let shared = anchor
  while (shared < main.length && (!values.has(main[shared]!.time) || main[shared]!.close <= 0)) shared++
  const reference = main[shared], baseline = reference && values.get(reference.time)
  const points: SeriesPoint[] = main.map(bar => ({ time: bar.time,
    value: baseline && reference && values.has(bar.time) ? values.get(bar.time)! / baseline * reference.close : null }))
  const last = [...main].reverse().find(bar => values.has(bar.time))
  const price = last && values.get(last.time)
  return { points, price, change: baseline && price ? (price / baseline - 1) * 100 : undefined }
}

registerNativeIndicator({
  type: COMPARISON_TYPE, title: 'Comparison', overlay: true, paneHint: 'price',
  multiInstance: true, legend: false, reactsToViewport: true,
  inputsSchema: () => [
    { key: 'symbol', title: 'Symbol', type: 'string', defval: '' },
    { key: 'name', title: 'Name', type: 'string', defval: '' },
    { key: 'color', title: 'Color', type: 'color', defval: COMPARISON_COLORS[0]! },
  ],
  defaultInputs: () => ({ symbol: '', name: '', color: COMPARISON_COLORS[0]! }),
  create() {
    let ctx: NativeIndicatorContext | undefined, inputs: Record<string, InputValue> = {}
    let bars: OHLCV[] = [], viewport: VisibleRange | undefined, suspended = false, stopped = false
    const liveBars = new Map<number, OHLCV>()
    let covered: { from: number; to: number } | undefined, pending: AbortController | undefined
    let unsubscribe: (() => void) | undefined, queued = false, failed = false
    const update = (state: ComparisonState) => {
      if (!ctx || stopped) return
      const runtime = comparisonRuntime(ctx.data)
      runtime.state.value = { ...runtime.state.value, [ctx.id]: state }
    }
    const active = () => !!ctx && !stopped && !suspended && !comparisonRuntime(ctx.data).paused
    const replaying = () => /^replay\d*:/.test(ctx?.symbol ?? '')
    const cancel = () => { pending?.abort(); pending = undefined; unsubscribe?.(); unsubscribe = undefined }
    function paint() {
      if (!ctx || !active()) return
      if (fromVela(ctx.symbol) === inputs.symbol) { ctx.emit({ series: [] }); update({ status: 'same' }); return }
      const from = comparisonRuntime(ctx.data).visibleRange?.()?.from ?? viewport?.from
      const { points, price, change } = comparisonPoints(ctx.bars(), bars, from)
      ctx.emit({ series: [{ id: 'comparison', title: String(inputs.name || inputs.symbol), paneId: 'price', kind: 'line',
        points, style: { color: String(inputs.color), width: 2, lineStyle: 'solid' },
        display: { legend: false, dataWindow: false } }] })
      const state = comparisonRuntime(ctx.data).state.value[ctx.id]
      update({ ...state, status: state?.status === 'error' ? 'error' : pending ? 'loading' : price === undefined ? 'empty' : 'ready', price, change })
    }
    function subscribe() {
      if (!ctx || unsubscribe || !covered || !active() || !ctx.live || replaying() || fromVela(ctx.symbol) === inputs.symbol) return
      const provider = ctx.data.providerInstance('opentrading') as OpenTradingProvider | undefined
      unsubscribe = provider?.subscribe(String(inputs.symbol), ctx.timeframe, bar => {
        if (!active()) return
        liveBars.set(bar.time, bar)
        const index = bars.findIndex(item => item.time === bar.time)
        if (index >= 0) bars[index] = bar
        else { bars.push(bar); bars.sort((a, b) => a.time - b.time) }
        paint()
      })
    }
    function schedule() {
      if (queued || !active() || failed) return
      queued = true
      queueMicrotask(() => { queued = false; void load() })
    }
    async function load() {
      if (!ctx || !active() || pending || failed) return
      if (fromVela(ctx.symbol) === inputs.symbol) {
        cancel(); ctx.emit({ series: [] }); update({ status: 'same' }); return
      }
      const timeframe = timeframes[ctx.timeframe] ?? ctx.timeframe
      const closeTime = (bar: OHLCV) => (bar as OHLCV & { closeTime?: number }).closeTime ?? periodEnd(bar.time, timeframe)
      const clock = comparisonRuntime(ctx.data).replayTime?.()
      const main = replaying() ? ctx.bars().filter(bar => (bar as OHLCV & { closed?: boolean }).closed !== false &&
        (clock === undefined || closeTime(bar) <= clock)) : ctx.bars()
      const first = main[0], last = main[main.length - 1]
      if (!first || !last) return
      if (covered && covered.from <= first.time && covered.to >= last.time) { paint(); subscribe(); return }
      const abort = pending = new AbortController()
      const from = !covered || first.time < covered.from ? first.time : covered.to + 1
      const to = covered && first.time < covered.from ? Math.min(last.time, covered.from - 1) : last.time
      const end = replaying() ? (to === last.time ? closeTime(last) : covered!.from) : to
      const current = ctx
      update({ ...comparisonRuntime(ctx.data).state.value[ctx.id], status: 'loading', error: undefined })
      try {
        let start = from
        while (start <= to && !abort.signal.aborted) {
          const result = await (replaying() ? chartApi.replayBars : chartApi.bars)({
            symbol: String(inputs.symbol), timeframe,
            start, end, limit: 1000,
          }, abort.signal)
          if (abort.signal.aborted || !active() || ctx !== current) return
          const page = result.bars.filter(bar => bar.time >= start && bar.time <= to &&
            (!replaying() || bar.closed && bar.closeTime <= end))
          if (!page.length) break
          bars = [...new Map([...bars, ...page, ...liveBars.values()].map(bar => [bar.time, bar])).values()].sort((a, b) => a.time - b.time)
          paint()
          const next = page[page.length - 1]!.time + 1
          if (next <= start) break
          start = next
        }
        if (abort.signal.aborted || !active()) return
        covered = { from: Math.min(covered?.from ?? from, from), to: Math.max(covered?.to ?? to, to) }
        current.setStatus(current.live && !replaying() ? 'live' : 'idle')
      } catch (error) {
        if (!abort.signal.aborted && active()) { failed = true; update({ status: 'error', error: String(error) }); current.setStatus('idle') }
      } finally {
        if (pending === abort) {
          pending = undefined
          if (active()) { paint(); subscribe(); if (!failed) schedule() }
        }
      }
    }
    function activity() {
      if (!active()) { cancel(); return }
      subscribe(); paint(); schedule()
    }
    function refresh() { failed = false; covered = undefined; cancel(); activity() }
    return {
      start(context, values) {
        ctx = context; inputs = { ...values }; stopped = false; suspended = false
        comparisonRuntime(ctx.data).actions.set(ctx.id, { refresh, activity })
        ctx.setStatus('loading'); activity()
      },
      onBars() { paint(); schedule() },
      onViewport(range) { viewport = range; paint() },
      setInputs(values) {
        const changed = values.symbol !== undefined && values.symbol !== inputs.symbol
        inputs = { ...inputs, ...values }
        if (changed) { bars = []; liveBars.clear(); refresh() } else paint()
      },
      suspend() { suspended = true; cancel() },
      resume() { suspended = false; failed = false; activity() },
      stop() {
        stopped = true; cancel()
        if (ctx) {
          const runtime = comparisonRuntime(ctx.data)
          runtime.actions.delete(ctx.id)
          const { [ctx.id]: _removed, ...rest } = runtime.state.value
          runtime.state.value = rest
        }
        ctx = undefined; bars = []; liveBars.clear()
      },
    }
  },
})
