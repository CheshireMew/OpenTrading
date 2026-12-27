import type { OHLCV, Vela, VisibleRange } from '@luxalgo/vela'
import { chartApi, type ChartBar } from './api'
import { type OpenTradingProvider } from './provider'
import { fromVela, timeframes } from './marketIdentity'
import { periodDuration, periodEnd } from './replayModel'
import { profileBarEnd, volumeProfileRuntime, volumeProfileTimeframe } from './volumeProfile'
import { FIXED_PROFILE_DATA, type FixedProfileReader } from './drawingExtensions'
import {isTickTimeframe} from './intervals.mjs'
import {createTradeVolumeProfiles,tradeProfileTarget,profileTradeLimit,type TradeProfileState} from './tradeVolumeProfile.mjs'

type Sample = { bars: Map<number, OHLCV>; live: Map<number, OHLCV>; covered: VisibleRange[]; target: VisibleRange; abort?: AbortController; retryAt: number }

/** Each drawing owns a time interval; panning the chart never changes its sample. */
export function installFixedVolumeProfiles(chart: Vela, repaint: (key: string, data: unknown) => void) {
  const runtime = volumeProfileRuntime(chart.data), samples = new Map<string, Sample>()
  let key = '', disposed = false, timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined, subscribing = false, generation = 0
  const timeframe = () => timeframes[chart.market.timeframe ?? '60'] ?? chart.market.timeframe ?? '1h'
  const replaying = () => /^replay\d*:/.test(chart.market.symbol ?? '')
  const cutoff = () => replaying() ? runtime.replayTime?.() ?? 0 : !chart.market.offline ? Date.now() : Infinity
  const active = () => !disposed && !runtime.paused
  const publish = () => repaint(FIXED_PROFILE_DATA, reader)
  const realIds=new Set<string>(),rangeErrors=new Map<string,TradeProfileState>()
  const exact=createTradeVolumeProfiles({resolve:async symbol=>{
    const provider=chart.data.providerInstance('opentrading') as OpenTradingProvider|undefined
    if(!provider)throw Error('profileTradesInvalid');return provider.resolve(symbol)
  },request:(query,signal)=>chartApi.footprints(query,signal),active,changed:publish})
  function reset() {
    for(const id of realIds)exact.drop(id)
    realIds.clear();rangeErrors.clear()
    generation++; for (const sample of samples.values()) sample.abort?.abort()
    samples.clear(); unsubscribe?.(); unsubscribe = undefined; subscribing = false
    clearTimeout(timer); timer = undefined
  }
  function missing(sample: Sample) {
    let from = sample.target.from
    for (const range of [...sample.covered].sort((a, b) => a.from - b.from)) {
      if (range.to <= from) continue
      if (range.from > from) return { from, to: Math.min(range.from, sample.target.to) }
      from = Math.max(from, range.to)
      if (from >= sample.target.to) return
    }
    return from < sample.target.to ? { from, to: sample.target.to } : undefined
  }
  async function subscribe() {
    if (unsubscribe || subscribing || chart.market.offline || replaying() || !active()) return
    const provider = chart.data.providerInstance('opentrading') as OpenTradingProvider | undefined
    if (!provider) return
    subscribing = true; const version = generation
    try {
      const info = await provider.resolve(chart.market.symbol ?? '')
      if (version !== generation || !active() || !info.timeframes.includes(volumeProfileTimeframe(timeframe()))) return
      unsubscribe = provider.subscribe(info.id, volumeProfileTimeframe(timeframe()), bar => {
        if (!active()) return
        for (const sample of samples.values()) if (bar.time >= sample.target.from && bar.time < sample.target.to) {
          sample.live.set(bar.time, bar); sample.bars.set(bar.time, bar)
        }
        publish()
      })
    } catch (error) { if (version === generation && active()) runtime.onError?.(error) }
    finally { if (version === generation) subscribing = false }
  }
  async function load(sample: Sample) {
    if (!active() || sample.abort || Date.now() < sample.retryAt || !missing(sample)) return
    const abort = sample.abort = new AbortController(), version = generation
    sample.retryAt = 0
    const dataTimeframe = volumeProfileTimeframe(timeframe()), step = periodDuration(dataTimeframe)
    try {
      const provider = chart.data.providerInstance('opentrading') as OpenTradingProvider | undefined
      if (provider) {
        const info = await provider.resolve(chart.market.symbol ?? '')
        if (abort.signal.aborted || version !== generation) return
        if (!info.timeframes.includes(dataTimeframe)) { sample.covered.push({ ...sample.target }); publish(); return }
      }
      let gap = missing(sample)
      while (gap && active() && !abort.signal.aborted && version === generation) {
        const end = Math.min(gap.to, gap.from + 1000 * step)
        const result = await (replaying() ? chartApi.replayBars : chartApi.bars)({
          symbol: fromVela(chart.market.symbol ?? ''), timeframe: dataTimeframe, start: gap.from, end: Math.min(end, cutoff()), limit: 1000,
        }, abort.signal)
        if (abort.signal.aborted || version !== generation || !active()) return
        for (const bar of result.bars) if (bar.time >= gap.from && bar.time < end && (!replaying() || bar.closed && bar.closeTime <= cutoff())) {
          sample.bars.set(bar.time, sample.live.get(bar.time) ?? bar)
        }
        sample.covered.push({ from: gap.from, to: end }); publish(); gap = missing(sample)
      }
      void subscribe()
    } catch (error) {
      if (!abort.signal.aborted && version === generation && active()) { sample.retryAt = Date.now() + 10_000; runtime.onError?.(error); publish() }
    } finally { if (sample.abort === abort) sample.abort = undefined }
  }
  function schedule() {
    if (!active() || timer) return
    timer = setTimeout(() => { timer = undefined; for (const sample of samples.values()) void load(sample) }, 120)
  }
  const reader: FixedProfileReader = { real(id,from,to,main,settings){
    const identity=`${chart.market.symbol}:${timeframe()}`
    if(identity!==key){reset();key=identity}
    if(!active())return
    realIds.add(id);rangeErrors.delete(id)
    const source=runtime.sourceBars?.()??main
    const keys=isTickTimeframe(timeframe())?new Set(main.map(bar=>(bar as OHLCV&{key?:string}).key)):undefined
    const selected=source.filter(bar=>keys?keys.has((bar as OHLCV&{key?:string}).key):bar.time>=from&&bar.time<=to)
    try{
      const clock=cutoff(),target=tradeProfileTarget(selected,{end:bar=>profileBarEnd(bar,timeframe()),cutoff:clock,rows:settings.rows,developing:!!(settings.showDevelopingPoc||settings.showDevelopingVa)})
      if(!target){exact.drop(id);rangeErrors.set(id,'empty');return}
      return exact.read(id,{...target,symbol:chart.market.symbol??'',maxTrades:profileTradeLimit(settings.maxTrades),valueArea:settings.valueAreaPct/100,live:!replaying()&&!chart.market.offline&&target.windows[target.windows.length-1]!.closeTime>clock})
    }catch{rangeErrors.set(id,'range');return}
  },read(id, from, to, main) {
    if(realIds.has(id)){exact.drop(id);realIds.delete(id);rangeErrors.delete(id)}
    const identity = `${chart.market.symbol}:${timeframe()}`
    if (identity !== key) { reset(); key = identity }
    if (!active()) return []
    const dataTimeframe = volumeProfileTimeframe(timeframe()), replay = replaying(), now = cutoff()
    if (dataTimeframe === timeframe()) {
      const keys=isTickTimeframe(timeframe())?new Set(main.map(bar=>(bar as OHLCV&{key?:string}).key)):undefined
      const rows=keys&&runtime.sourceBars?runtime.sourceBars().filter(bar=>keys.has((bar as OHLCV&{key?:string}).key)):main
      return rows.filter(bar => !replay || (bar as Partial<ChartBar>).closed !== false && profileBarEnd(bar, timeframe()) <= now)
    }
    const step = periodDuration(dataTimeframe)
    const target = { from, to: Math.min(periodEnd(to, timeframe()), now) }
    target.to = replay ? Math.floor(target.to / step) * step : Math.ceil(target.to / step) * step
    if (target.to <= target.from) return []
    let sample = samples.get(id)
    if (!sample) { sample = { bars: new Map(), live: new Map(), covered: [], target, retryAt: 0 }; samples.set(id, sample) }
    if (sample.target.from !== target.from || sample.target.to !== target.to) {
      sample.abort?.abort(); sample.abort = undefined
      sample.retryAt = 0
    }
    sample.target = target
    schedule()
    if (!sample.bars.size && !missing(sample)) return main.filter(bar => !replay || profileBarEnd(bar, timeframe()) <= now)
    return [...sample.bars.values()].filter(bar => bar.time >= target.from && bar.time < target.to && (!replay || profileBarEnd(bar, dataTimeframe) <= now)).sort((a, b) => a.time - b.time)
  }, state(id) {
    if(realIds.has(id))return rangeErrors.get(id)??exact.state(id)
    const sample = samples.get(id)
    if (!sample) return volumeProfileTimeframe(timeframe()) === timeframe() ? 'empty' : 'loading'
    if (sample.retryAt) return 'error'
    return missing(sample) ? 'loading' : sample.bars.size ? 'ready' : 'empty'
  } }
  const activity = () => {
    if (!active()) {exact.pause(); for (const sample of samples.values()) sample.abort?.abort(); unsubscribe?.(); unsubscribe = undefined }
    else {exact.resume(); for (const sample of samples.values()) sample.retryAt = 0; schedule() }
    publish()
  }
  runtime.actions.add(activity)
  const prune = () => {
    const ids = new Set(chart.drawings.all().filter(item => item.visible && item.type === 'fixedrangevp').map(item => item.id))
    for(const id of realIds)if(!ids.has(id)){exact.drop(id);realIds.delete(id);rangeErrors.delete(id)}
    for (const [id, sample] of samples) if (!ids.has(id)) { sample.abort?.abort(); samples.delete(id) }
    if (!samples.size) { unsubscribe?.(); unsubscribe = undefined }
  }
  const offDrawings = ['drawing:created', 'drawing:edited', 'drawing:removed'].map(event => chart.on(event, prune))
  const offMarket = chart.on('market:changed', () => {
    if (key && key !== `${chart.market.symbol}:${timeframe()}`) { reset(); key = '' }
    publish()
  })
  publish()
  return () => { disposed = true; reset();exact.dispose(); runtime.actions.delete(activity); offDrawings.forEach(off => off()); offMarket(); repaint(FIXED_PROFILE_DATA, null) }
}
