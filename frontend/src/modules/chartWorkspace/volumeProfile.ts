import { getNativeIndicator, registerNativeIndicator } from '@luxalgo/vela/plugin'
import type { DataControl, InputValue, NativeIndicatorContext, NativeIndicatorDescriptor, OHLCV, Vela, VisibleRange } from '@luxalgo/vela'
import { chartApi, type ChartBar } from './api'
import { type OpenTradingProvider } from './provider'
import { fromVela, timeframes } from './marketIdentity'
import { periodDuration, periodEnd } from './replayModel'
import {isTickTimeframe} from './intervals.mjs'
import {createTradeVolumeProfiles,tradeProfileTarget,profileTradeLimit,PROFILE_TRADE_LIMIT,type TradeProfileState} from './tradeVolumeProfile.mjs'

type Inputs = Record<string, InputValue>
export const VOLUME_PROFILE_DEFAULTS = { rows: 160, widthPct: 16, upColor: '#3b8cff', downColor: '#f4729a', showPoc: true, valueAreaPct: 70, profileSource:'candles',maxTrades:PROFILE_TRADE_LIMIT }
export type VolumeProfile = { rows: { price: number; up: number; down: number }[]; rowHeight: number; maxVolume: number; total: number; poc: number; vaFrom: number; vaTo: number }
export type VolumeProfileSource = {
  bars: readonly OHLCV[]; revision: number; timeframe: string; dataTimeframe: string; inputs: Inputs
  cutoff: () => number; replay: boolean; onViewport: (range: VisibleRange) => void
  profileFor?: (bars:readonly OHLCV[])=>VolumeProfile|undefined
  tradeState?:()=>TradeProfileState
}

// Keep several lower-timeframe candles per chart candle without downloading
// minute history for months or years shown on a daily, weekly or monthly chart.
export function volumeProfileTimeframe(timeframe: string) {
  const chartTimeframe = timeframes[timeframe] ?? timeframe
  if(isTickTimeframe(chartTimeframe))return chartTimeframe
  if(chartTimeframe.endsWith('s'))return '1s'
  const lower: Record<string, string> = {
    '1m': '1m', '5m': '1m', '15m': '1m', '30m': '5m',
    '1h': '5m', '4h': '15m', '1d': '1h', '1w': '4h', '1M': '1d',
  }
  if(lower[chartTimeframe])return lower[chartTimeframe]
  const size=periodDuration(chartTimeframe)
  return size<30*60000?'1m':size<4*3600000?'5m':size<86400000?'15m':size<7*86400000?'1h':size<28*86400000?'4h':'1d'
}
type Runtime = { paused: boolean; replayTime?: () => number | undefined; timezone?:()=>string; visibleRange?: () => VisibleRange | null; sourceBars?: () => readonly OHLCV[]; onError?: (error: unknown) => void; actions: Set<() => void> }
const runtimes = new WeakMap<DataControl, Runtime>()
export function volumeProfileRuntime(data: DataControl) {
  let runtime = runtimes.get(data)
  if (!runtime) { runtime = { paused: false, actions: new Set() }; runtimes.set(data, runtime) }
  return runtime
}

// Old layouts stored the SDK's large, 24-row default. Preserve explicit edits.
export function upgradeVolumeProfileInputs(chart: Vela) {
  for (const handle of chart.indicators().filter(item => item.nativeType === 'vpvr')) {
    const inputs = handle.inputValues()
    if (Number(inputs.profileVersion) >= 2) continue
    const legacy = inputs.profileVersion !== 1 && inputs.rows === 24 && inputs.widthPct === 30
    handle.setInputs({ ...inputs, ...(legacy ? { rows: 160, widthPct: 16 } : {}),
      ...(inputs.upColor === '#4f86b5' || legacy && inputs.upColor === '#2962ff' ? { upColor: VOLUME_PROFILE_DEFAULTS.upColor } : {}),
      ...(inputs.downColor === '#947a9e' || legacy && inputs.downColor === '#f23645' ? { downColor: VOLUME_PROFILE_DEFAULTS.downColor } : {}), profileVersion: 2 })
  }
}

function lowerBound(bars: readonly OHLCV[], time: number) {
  let lo = 0, hi = bars.length
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (bars[mid]!.time < time) lo = mid + 1; else hi = mid }
  return lo
}
export const profileBarEnd = (bar: OHLCV, timeframe: string) =>
  (bar as Partial<ChartBar>).closeTime ?? periodEnd(bar.time, timeframe)

/** Include the full visible chart candles, then clip at the live/replay clock. */
export function volumeProfileWindow(bars: readonly OHLCV[], range: VisibleRange, timeframe: string, cutoff = Infinity): VisibleRange | undefined {
  if (!bars.length || !Number.isFinite(range.from) || !Number.isFinite(range.to) || range.to < range.from) return
  let first = lowerBound(bars, range.from)
  if (first > 0 && profileBarEnd(bars[first - 1]!, timeframe) > range.from) first--
  const last = lowerBound(bars, range.to + 1) - 1
  if (first > last || first >= bars.length || last < 0) return
  const from = bars[first]!.time, to = Math.min(profileBarEnd(bars[last]!, timeframe), cutoff)
  return to > from ? { from, to } : undefined
}

/** Volume is conserved; each source candle contributes only to prices it traded through. */
export function buildVolumeProfile(bars: readonly OHLCV[], rowCount: number, valueArea = .7): VolumeProfile | undefined {
  const valid = bars.filter(bar => [bar.low, bar.high, bar.volume].every(Number.isFinite) && bar.high >= bar.low && (bar.volume ?? 0) > 0)
  if (!valid.length) return
  let min = Infinity, max = -Infinity
  for (const bar of valid) { min = Math.min(min, bar.low); max = Math.max(max, bar.high) }
  const count = max > min ? Math.max(2, Math.min(400, Math.round(rowCount))) : 1
  const rowHeight = max > min ? (max - min) / count : Math.max(Math.abs(min) * 1e-6, 1e-8)
  if (max === min) min -= rowHeight / 2
  const rows = Array.from({ length: count }, (_, i) => ({ price: min + i * rowHeight, up: 0, down: 0 }))
  const index = (price: number) => Math.max(0, Math.min(count - 1, Math.floor((price - min) / rowHeight)))
  for (const bar of valid) {
    const volume = bar.volume!,tick=bar as OHLCV&{key?:string;buyVolume?:number;sellVolume?:number}
    const measured=tick.key?.startsWith('tick:')&&Number.isFinite(tick.buyVolume)&&Number.isFinite(tick.sellVolume)&&tick.buyVolume!>=0&&tick.sellVolume!>=0&&Math.abs(tick.buyVolume!+tick.sellVolume!-volume)<1e-8*Math.max(1,volume)
    const up=measured?tick.buyVolume!:bar.close>=bar.open?volume:0,down=measured?tick.sellVolume!:volume-up
    if (bar.high === bar.low) { const row=rows[index(bar.low)]!;row.up+=up;row.down+=down;continue }
    for (let i = index(bar.low), last = index(bar.high); i <= last; i++) {
      const row = rows[i]!, overlap = Math.min(bar.high, row.price + rowHeight) - Math.max(bar.low, row.price)
      if (overlap > 0) { const share=overlap/(bar.high-bar.low);row.up+=up*share;row.down+=down*share }
    }
  }
  let total = 0, maxVolume = 0, poc = 0
  for (const [i, row] of rows.entries()) {
    const volume = row.up + row.down; total += volume
    if (volume > maxVolume) { maxVolume = volume; poc = i }
  }
  let vaFrom = poc, vaTo = poc, accumulated = maxVolume
  const target = total * Math.max(0, Math.min(1, valueArea))
  while (accumulated < target && (vaFrom > 0 || vaTo < count - 1)) {
    const below = vaFrom > 0 ? rows[vaFrom - 1]!.up + rows[vaFrom - 1]!.down : -1
    const above = vaTo < count - 1 ? rows[vaTo + 1]!.up + rows[vaTo + 1]!.down : -1
    if (above >= below) { vaTo++; accumulated += above } else { vaFrom--; accumulated += below }
  }
  return { rows, rowHeight, total, maxVolume, poc, vaFrom, vaTo }
}

const extended = new WeakSet<NativeIndicatorDescriptor>()
export function registerVolumeProfileDefinition() {
  const original = getNativeIndicator('vpvr')
  if (!original || extended.has(original)) return
  const descriptor: NativeIndicatorDescriptor = {
    ...original,
    defaultInputs: () => ({ ...VOLUME_PROFILE_DEFAULTS }),
    inputsSchema: () => [
      {key:'profileSource',title:'Volume source',type:'string',defval:'candles',options:['candles','trades']},
      {key:'maxTrades',title:'Maximum trades',type:'int',defval:PROFILE_TRADE_LIMIT,min:1,max:3000000},
      ...original.inputsSchema().map(input => ({ ...input, defval: VOLUME_PROFILE_DEFAULTS[input.key as keyof typeof VOLUME_PROFILE_DEFAULTS] ?? input.defval })),
    ],
    create() {
      let ctx: NativeIndicatorContext | undefined, source: VolumeProfileSource | undefined, viewport: VisibleRange | undefined
      let stopped = false, suspended = false, pending: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined
      let unsubscribe: (() => void) | undefined, covered: VisibleRange[] = [], failedUntil = 0
      const samples = new Map<number, OHLCV>()
      const liveSamples = new Map<number, OHLCV>()
      const runtime = () => volumeProfileRuntime(ctx!.data)
      const active = () => !!ctx && !stopped && !suspended && !runtime().paused
      const replaying = () => /^replay\d*:/.test(ctx?.symbol ?? '')
      const cutoff = () => {
        const bars = ctx?.bars()
        return replaying() ? runtime().replayTime?.() ?? bars?.[bars.length - 1]?.time ?? 0 : ctx?.live ? Date.now() : Infinity
      }
      const publish = () => { if (active() && source) ctx!.pushData(source) }
      const exact:ReturnType<typeof createTradeVolumeProfiles>=createTradeVolumeProfiles({
        resolve:async symbol=>{const provider=ctx?.data.providerInstance('opentrading') as OpenTradingProvider|undefined;if(!provider)throw Error('profileTradesInvalid');return provider.resolve(symbol)},
        request:(query,signal)=>chartApi.footprints(query,signal),active,changed:()=>{if(source)source.revision++;if(active()&&ctx)ctx.setStatus(exact.state(ctx.id)==='loading'?'loading':ctx.live&&!replaying()?'live':'idle');publish()},
      })
      function updateBars() {
        if (!source || !ctx) return
        source.bars = source.inputs.profileSource==='trades'||source.dataTimeframe === source.timeframe ? runtime().sourceBars?.()??ctx.bars() : [...samples.values()].sort((a, b) => a.time - b.time)
        source.revision++; publish()
      }
      function cancel() { clearTimeout(timer); timer = undefined; pending?.abort(); pending = undefined; unsubscribe?.(); unsubscribe = undefined }
      function window() {
        const range = viewport ?? runtime().visibleRange?.()
        return ctx && range ? volumeProfileWindow(ctx.bars(), range, source!.timeframe, cutoff()) : undefined
      }
      function missing(target: VisibleRange) {
        let from = target.from
        for (const part of [...covered].sort((a, b) => a.from - b.from)) {
          if (part.to <= from) continue
          if (part.from > from) return { from, to: Math.min(part.from, target.to) }
          from = Math.max(from, part.to)
          if (from >= target.to) return
        }
        return from < target.to ? { from, to: target.to } : undefined
      }
      function schedule() {
        if (!active() || timer || pending || Date.now() < failedUntil || source?.inputs.profileSource==='trades'||source?.dataTimeframe === source?.timeframe) return
        timer = setTimeout(() => { timer = undefined; void load() }, 120)
      }
      async function load() {
        if (!active() || !ctx || !source || pending) return
        const target = window()
        if (!target) return
        const step = periodDuration(source.dataTimeframe)
        // A replay may stop inside an hour/day source candle. Leave that candle
        // uncovered until it closes, so the next load can fetch it in full.
        const align = (range: VisibleRange) => {
          if (replaying()) range.to = Math.floor(range.to / step) * step
          else if (ctx?.live) range.to = Math.ceil(range.to / step) * step
          return range
        }
        align(target)
        let gap = missing(target)
        if (!gap && unsubscribe) { ctx.setStatus(ctx.live && !replaying() ? 'live' : 'idle'); return }
        const abort = pending = new AbortController(), current = ctx
        if (gap) current.setStatus('loading')
        try {
          const provider = current.data.providerInstance('opentrading') as OpenTradingProvider | undefined
          if (provider) {
            const info = await provider.resolve(current.symbol)
            if (abort.signal.aborted || !active() || ctx !== current) return
            // Do not silently substitute chart candles when the required lower
            // timeframe is unavailable for this symbol.
            if (!info.timeframes.includes(source.dataTimeframe)) { covered.push(target); return }
            if (current.live && !replaying() && !unsubscribe) unsubscribe = provider.subscribe(fromVela(current.symbol), source.dataTimeframe, bar => {
              if (!active()) return
              liveSamples.set(bar.time, bar); samples.set(bar.time, bar); updateBars()
            })
          }
          while (gap && !abort.signal.aborted && active()) {
            const end = Math.min(gap.to, gap.from + 1000 * step)
            const result = await (replaying() ? chartApi.replayBars : chartApi.bars)({
              symbol: fromVela(current.symbol), timeframe: source.dataTimeframe, start: gap.from, end: Math.min(end, cutoff()), limit: 1000,
            }, abort.signal)
            if (abort.signal.aborted || !active() || ctx !== current) return
            for (const bar of result.bars) if (bar.time >= gap.from && bar.time < end &&
              (!replaying() || bar.closed && bar.closeTime <= cutoff())) samples.set(bar.time, liveSamples.get(bar.time) ?? bar)
            covered.push({ from: gap.from, to: end }); updateBars()
            // A pan can supersede a long download. Keep completed pages and
            // continue only with the newly visible interval.
            const next = window()
            if (!next) break
            gap = missing(align(next))
          }
        } catch (error) {
          if (!abort.signal.aborted && active()) { failedUntil = Date.now() + 10_000; runtime().onError?.(error) }
        } finally {
          if (pending === abort) { pending = undefined; if (active()) current.setStatus(current.live && !replaying() ? 'live' : 'idle') }
        }
      }
      function activity() {
        if (!active()) { cancel();exact.pause(); return }
        exact.resume()
        failedUntil = 0; updateBars(); schedule()
        if (source?.dataTimeframe === source?.timeframe) ctx!.setStatus(ctx!.live && !replaying() ? 'live' : 'idle')
      }
      return {
        start(context, inputs) {
          ctx = context; stopped = false; suspended = false
          source = { bars: [], revision: 0, timeframe: timeframes[ctx.timeframe] ?? ctx.timeframe, dataTimeframe: volumeProfileTimeframe(ctx.timeframe), inputs: { ...VOLUME_PROFILE_DEFAULTS,...inputs }, replay: replaying(), cutoff,
            profileFor(bars){
              const clock=cutoff(),target=tradeProfileTarget(bars,{end:bar=>profileBarEnd(bar,source!.timeframe),cutoff:clock,rows:Number(source!.inputs.rows)})
              if(!target||!ctx){if(ctx)exact.drop(ctx.id);return}
              return exact.read(ctx.id,{...target,symbol:ctx.symbol,maxTrades:profileTradeLimit(source!.inputs.maxTrades),valueArea:Number(source!.inputs.valueAreaPct)/100,live:ctx.live&&!replaying()&&target.windows[target.windows.length-1]!.closeTime>clock})?.profile
            },tradeState:()=>ctx?exact.state(ctx.id):'empty',
            onViewport(range) {
              const changed = range.from !== viewport?.from || range.to !== viewport?.to
              viewport = range
              if (changed) { pending?.abort(); pending = undefined;schedule() }
            } }
          runtime().actions.add(activity); ctx.emit({}); activity()
        },
        onBars() { updateBars(); schedule() },
        onViewport(range) { source?.onViewport(range) },
        setInputs(inputs) { if (source) {source.inputs = { ...source.inputs, ...inputs };cancel();if(ctx)exact.drop(ctx.id);updateBars();schedule()} },
        suspend() { suspended = true; cancel();exact.pause(); ctx?.pushData(null) },
        resume() { suspended = false; activity() },
        stop() { stopped = true; cancel();exact.dispose(); if (ctx) { runtime().actions.delete(activity); ctx.pushData(null) }; ctx = undefined; source = undefined; samples.clear(); liveSamples.clear(); covered = [] },
      }
    },
  }
  extended.add(descriptor); registerNativeIndicator(descriptor)
}
