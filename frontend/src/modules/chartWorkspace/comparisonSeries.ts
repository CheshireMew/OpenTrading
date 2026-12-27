import { shallowRef, type ShallowRef } from 'vue'
import { registerNativeIndicator } from '@luxalgo/vela/plugin'
import type { DataControl, InputValue, NativeIndicatorContext, OHLCV, SeriesPoint, VisibleRange } from '@luxalgo/vela'
import { chartApi } from './api'
import { type OpenTradingProvider } from './provider'
import { fromVela, timeframes } from './marketIdentity'
import { periodEnd, periodStart } from './replayModel'
import {isTickTimeframe} from './intervals.mjs'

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
export const COMPARISON_MODES = ['percent', 'price', 'pane'] as const
export type ComparisonMode = typeof COMPARISON_MODES[number]
export const comparisonMode = (value: unknown): ComparisonMode => COMPARISON_MODES.includes(value as ComparisonMode) ? value as ComparisonMode : 'percent'
export const comparisonModeLabel = (mode: ComparisonMode) => ({ percent: 'comparisonPercent', price: 'comparisonPriceScale', pane: 'comparisonPane' }[mode])
export type ComparisonState = { status: 'loading' | 'ready' | 'empty' | 'error' | 'same'; error?: string; change?: number; price?: number; time?: number }
type Runtime = { state: ShallowRef<Record<string, ComparisonState>>; paused: boolean; replayTime?: () => number | undefined; visibleRange?: () => VisibleRange | null; visibleLogicalRange?:()=>VisibleRange|undefined; actions: Map<string, { refresh: () => void; activity: () => void }> }
const runtimes = new WeakMap<DataControl, Runtime>()
export function comparisonRuntime(data: DataControl): Runtime {
  let runtime = runtimes.get(data)
  if (!runtime) { runtime = { state: shallowRef({}), paused: false, actions: new Map() }; runtimes.set(data, runtime) }
  return runtime
}

export function comparisonBarEnd(bar: OHLCV, timeframe: string) {
  return (bar as OHLCV & { closeTime?: number }).closeTime ??
    bar.time + periodEnd(bar.time, timeframe) - periodStart(bar.time, timeframe)
}

/** Adopt observations into the containing chart candle, without filling missing sessions. */
export function comparisonPoints(main: readonly OHLCV[], other: readonly OHLCV[], from?: number, timeframe = '1h', mode: ComparisonMode = 'percent', to = Infinity,logical?:VisibleRange) {
  const tick=isTickTimeframe(timeframe)
  const valid = other.filter(bar => Number.isFinite(bar.time) && Number.isFinite(bar.close) && bar.close > 0)
    .sort((left, right) => tick?comparisonBarEnd(left,timeframe)-comparisonBarEnd(right,timeframe):left.time-right.time)
  const aligned: (OHLCV | undefined)[] = []
  let cursor = 0
  for (const bar of main) {
    if(tick){
      // Trade IDs belong to one symbol. Align different symbols only by the
      // actual last-trade time, without pairing their unrelated Nth trades.
      let low=0,high=valid.length
      const end=comparisonBarEnd(bar,timeframe)
      while(low<high){const middle=(low+high)>>>1;if(comparisonBarEnd(valid[middle]!,timeframe)<=end)low=middle+1;else high=middle}
      const candidate=valid[low-1]
      aligned.push(candidate&&comparisonBarEnd(candidate,timeframe)>=bar.time?candidate:undefined)
      continue
    }
    while (cursor < valid.length && valid[cursor]!.time < bar.time) cursor++
    const end = comparisonBarEnd(bar, timeframe)
    let value: OHLCV | undefined
    while (cursor < valid.length && valid[cursor]!.time < end) value = valid[cursor++]
    aligned.push(value)
  }
  let anchor = 0
  if(tick)anchor=Math.max(0,Math.min(main.length-1,Math.ceil(logical?.from??0)))
  else while (anchor + 1 < main.length && main[anchor + 1]!.time <= (from ?? main[0]!.time)) anchor++
  // Each symbol starts at 0% at its own first visible observation. Its price
  // transform must use the MAIN visible baseline, even if its session opens later.
  let shared = anchor
  while (shared < main.length && !aligned[shared]) shared++
  const reference = main[anchor]?.close, baseline = aligned[shared]?.close
  const points: SeriesPoint[] = main.map((bar, index) => ({ time: bar.time,
    value: aligned[index] ? mode !== 'percent' ? aligned[index]!.close : baseline && reference && reference > 0
      ? aligned[index]!.close / baseline * reference : null : null }))
  const last = [...aligned].reverse().find(bar => bar !== undefined), price = last?.close
  const visible = aligned.some((bar, index) => bar && index >= anchor && (tick?index<=(logical?.to??Infinity):main[index]!.time<=to))
  return { points, price, time: last?.time, visible, change: baseline && price ? (price / baseline - 1) * 100 : undefined }
}

registerNativeIndicator({
  type: COMPARISON_TYPE, title: 'Comparison', overlay: true, paneHint: 'price',
  multiInstance: true, legend: false, reactsToViewport: true,
  inputsSchema: () => [
    { key: 'symbol', title: 'Symbol', type: 'string', defval: '' },
    { key: 'name', title: 'Name', type: 'string', defval: '' },
    { key: 'color', title: 'Color', type: 'color', defval: COMPARISON_COLORS[0]! },
    { key: 'mode', title: 'Display', type: 'string', defval: 'percent' },
  ],
  defaultInputs: () => ({ symbol: '', name: '', color: COMPARISON_COLORS[0]!, mode: 'percent' }),
  create() {
    let ctx: NativeIndicatorContext | undefined, inputs: Record<string, InputValue> = {}
    let bars: OHLCV[] = [], viewport: VisibleRange | undefined, suspended = false, stopped = false
    const liveBars = new Map<number|string, OHLCV>()
    let covered: { from: number; to: number } | undefined, pending: AbortController | undefined
    let unsubscribe: (() => void) | undefined, queued = false, failed = false
    const update = (state: ComparisonState) => {
      if (!ctx || stopped) return
      const runtime = comparisonRuntime(ctx.data)
      runtime.state.value = { ...runtime.state.value, [ctx.id]: state }
    }
    const active = () => !!ctx && !stopped && !suspended && !comparisonRuntime(ctx.data).paused
    const replaying = () => /^replay\d*:/.test(ctx?.symbol ?? '')
    const timeframe = () => timeframes[ctx!.timeframe] ?? ctx!.timeframe
    const barKey=(bar:OHLCV)=>isTickTimeframe(timeframe())?(bar as OHLCV&{key:string}).key:bar.time
    const order=(left:OHLCV,right:OHLCV)=>isTickTimeframe(timeframe())?(BigInt((left as OHLCV&{firstTradeId:string}).firstTradeId)<BigInt((right as OHLCV&{firstTradeId:string}).firstTradeId)?-1:1):left.time-right.time
    const replayCutoff = () => comparisonRuntime(ctx!.data).replayTime?.() ??
      Math.max(0, ...ctx!.bars().filter(bar => (bar as OHLCV & { closed?: boolean }).closed !== false).map(bar => comparisonBarEnd(bar, timeframe())))
    const cancel = () => { pending?.abort(); pending = undefined; unsubscribe?.(); unsubscribe = undefined }
    function paint() {
      if (!ctx || !active()) return
      if (fromVela(ctx.symbol) === inputs.symbol) { ctx.emit({ series: [] }); update({ status: 'same' }); return }
      const range = comparisonRuntime(ctx.data).visibleRange?.() ?? viewport
      const cutoff = replaying() ? replayCutoff() : Infinity
      const known = replaying() ? bars.filter(bar => (bar as OHLCV & { closed?: boolean }).closed !== false && comparisonBarEnd(bar, timeframe()) <= cutoff) : bars
      const { points, price, change, time, visible } = comparisonPoints(ctx.bars(), known, range?.from, timeframe(), comparisonMode(inputs.mode), range?.to,comparisonRuntime(ctx.data).visibleLogicalRange?.())
      ctx.emit({ series: [{ id: 'comparison', title: String(inputs.name || inputs.symbol), paneId: 'price', kind: 'line',
        points, style: { color: String(inputs.color), width: 2, lineStyle: 'solid' },
        display: { legend: false, dataWindow: false } }] })
      const state = comparisonRuntime(ctx.data).state.value[ctx.id]
      update({ ...state, status: state?.status === 'error' ? 'error' : pending ? 'loading' : !visible ? 'empty' : 'ready', price, change, time })
    }
    function subscribe() {
      if (!ctx || unsubscribe || !covered || !active() || !ctx.live || replaying() || fromVela(ctx.symbol) === inputs.symbol) return
      const provider = ctx.data.providerInstance('opentrading') as OpenTradingProvider | undefined
      unsubscribe = provider?.subscribe(String(inputs.symbol), ctx.timeframe, bar => {
        if (!active()) return
        liveBars.set(barKey(bar), bar)
        const index = bars.findIndex(item => barKey(item) === barKey(bar))
        if (index >= 0) bars[index] = bar
        else { bars.push(bar); bars.sort(order);if(isTickTimeframe(timeframe())&&bars.length>40000)bars=bars.slice(-40000) }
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
      const tf = timeframe(), main = ctx.bars()
      const first = main[0], last = main[main.length - 1]
      if (!first || !last) return
      const upper = Math.min(comparisonBarEnd(last, tf), replaying() ? replayCutoff() : Infinity) - (isTickTimeframe(tf)?0:1)
      if (upper < first.time) { paint(); return }
      if (covered && covered.from <= first.time && covered.to >= upper) { paint(); subscribe(); return }
      const abort = pending = new AbortController()
      const older = covered && first.time < covered.from
      // A replay can advance inside the same chart candle. Revisit the source
      // window whose final close was not available at the preceding cutoff.
      const overlap = replaying() && covered ? comparisonBarEnd(last, tf) - last.time : 0
      const from = !covered || older ? first.time : Math.max(first.time, covered.to + 1 - overlap)
      const to = older ? Math.min(upper, covered!.from - 1) : upper
      const end = replaying() ? to + 1 : to
      const current = ctx
      update({ ...comparisonRuntime(ctx.data).state.value[ctx.id], status: 'loading', error: undefined })
      try {
        let start = from
        if(isTickTimeframe(tf)){
          let before:string|undefined,received=0
          while(received<40000&&!abort.signal.aborted){
            const result=await chartApi.tickBars({symbol:String(inputs.symbol),timeframe:tf,limit:Math.min(Number(tf.slice(0,-1))>=1000?64:1000,40000-received),...(before?{before}:{end:to+1})},abort.signal)
            if(abort.signal.aborted||!active()||ctx!==current)return
            received+=result.bars.length
            const page=result.bars.filter(bar=>bar.time<=to&&bar.closeTime>=from)
            bars=[...new Map([...bars,...page,...liveBars.values()].map(bar=>[barKey(bar),bar])).values()].sort(order).slice(-40000)
            paint()
            if(!result.bars.length||result.history_exhausted||!result.next_before||result.bars[0]!.closeTime<from)break
            if(before&&BigInt(result.next_before)>=BigInt(before))throw Error('Individual-trade comparison cursor did not advance')
            before=result.next_before
          }
        }else while (start <= to && !abort.signal.aborted) {
          const result = await (replaying() ? chartApi.replayBars : chartApi.bars)({
            symbol: String(inputs.symbol), timeframe: tf,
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
