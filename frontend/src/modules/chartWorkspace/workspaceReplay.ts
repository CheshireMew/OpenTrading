import { computed, reactive, ref, watch, toRef, type Ref } from 'vue'
import { rememberPreferences } from '@/composables/rememberPreferences'
import type { DataProvider, BarRange, OHLCV, Vela } from '@luxalgo/vela'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { chartApi, type ChartBar, type ChartSymbol } from './api'
import { fromVela, velaSymbol, timeframes } from './provider'
import { ReplayAccount, ReplayPacer, aggregateMinute as aggregateSource, periodStart as candleStart, periodEnd as candleEnd, periodDuration, MINUTE, type Side, type OrderKind, type OrderProtection } from './replayModel'
import { paperCapital } from './paperCapital'
import { quantityForAmount,quantityForOrder } from './replayQuantity'
import { cw } from './locale'
import { catalogSymbolIcon } from './symbolIcons'
import type { PaperJournal } from './paperJournal'
import { readCosts, writeCosts, validCosts, type ExecutionCosts, type FundingRate } from './executionCosts'
import { loadFundingHistory } from './fundingHistory'
import {createReplayPeers} from './replayPeers'
import {readReplayCheckpoint,type ReplayCheckpoint} from './replaySession'
import type {PaperRecord} from './paperJournalModel'
import {readMargin,writeMargin,validMargin,type MarginSettings} from './paperMargin'
import {supportsTimeframe,replaySourceTimeframe,isTickTimeframe} from './intervals.mjs'

class ReplayHistoryUnavailable extends Error {}

export type ReplaySourceBar = { sessionId: string; symbolId: string; bar: ChartBar }

export function createWorkspaceReplay(deps: { workspace: Ref<VelaWorkspace | undefined>; symbols: Ref<ChartSymbol[]>; settled?:()=>Promise<void>; changed?:()=>void; journal?: PaperJournal }) {
  const open = ref(false), active = ref(false), loading = ref(false), playing = ref(false), picking = ref(false)
  const processing = ref(false)
  const error = ref(''), now = ref(0), speed = ref(1), amount = ref(1000), ended = ref(false)
  const account = reactive(new ReplayAccount()), clock = new ReplayPacer()
  const costs = computed(() => account.costs), costError = ref('')
  const margin=computed(()=>account.margin)
  function setMargin(value:MarginSettings){
    error.value=''
    if(account.position||account.pendingOrders.length){error.value=cw('paperCostsLocked');return false}
    if(!symbol.value||!validMargin(value)||value.mode!=='cash'&&value.maintenance+account.costs.taker>=1/value.leverage){error.value=cw('paperInvalidMargin');return false}
    try{writeMargin(symbol.value,value)}catch{error.value=cw('paperCostsSaveFailed');return false}
    account.margin={...value};changed();return true
  }
  let fundingRates: FundingRate[] = [], fundingIndex = 0
  async function setCosts(value: ExecutionCosts) {
    if (account.position || account.pendingOrders.length) { error.value = cw('paperCostsLocked'); return false }
    if (!symbol.value || !validCosts(value)||value.mode==='book') { error.value = cw('paperInvalidCosts'); return false }
    if(account.margin.mode!=='cash'&&account.margin.maintenance+value.taker>=1/account.margin.leverage){error.value=cw('paperInvalidMargin');return false}
    const epoch = generation, info = symbol.value
    loading.value = true; pause()
    try {
      const rates = value.funding && !account.costs.funding ? await loadFundingHistory(info, now.value, ceiling, abort.signal) : undefined
      if (epoch !== generation || disposed) return false
      writeCosts(info, value)
      if (rates) { fundingRates = rates; fundingIndex = 0 }
      account.costs = { ...value }; error.value = ''; return true
    } catch (cause) { error.value = cause instanceof Error ? cause.message : cw('paperCostsSaveFailed'); return false }
    finally { if (epoch === generation) {loading.value = false;changed()} }
  }
  const capital = computed(() => paperCapital([account], account.initialBalance))
  function setInitialBalance(value: number) {
    if (!capital.value.canConfigure) { error.value = cw('paperCapitalLocked'); return false }
    if (!Number.isFinite(value) || value <= 0 || value + account.realized < 0) { error.value = cw('paperInvalidCapital'); return false }
    account.initialBalance = value; error.value = ''; changed(); return true
  }
  const listeners = new Set<(bar: OHLCV) => void>(), pulses = new Set<(now: number) => void>()
  const sourceListeners = new Set<(event: ReplaySourceBar) => void>(), sessionId = ref('')
  const sourceStep = ref('1m'), symbol = ref<ChartSymbol>(), timeframe = ref('5m'), cellId = ref('')
  const synchronized=ref(false),stepInterval=ref('source')
  const stopReplayPreferences = rememberPreferences('replay', { speed, amount, synchronized, stepInterval, initialBalance: toRef(account, 'initialBalance') }, {
    speed: value => [1, 2, 5, 10, 30, 60, 120].includes(value), amount: value => value > 0, initialBalance: value => value > 0,
    stepInterval: value => value === 'source' || /^[1-9]\d*[smhdwM]$/.test(value),
  })
  clock.setSpeed(speed.value, performance.now())
  let stepBusy=false,cancelStep=false,stepSettled:Promise<void>=Promise.resolve()
  const stepOptions=computed(()=>[...new Set([...(symbol.value?.timeframes??[]),timeframe.value])].filter(tf=>sourceStep.value==='1d'||periodDuration(tf)<=86400000))
  let journalTracker:ReturnType<PaperJournal['track']>|undefined
  let lastCheckpoint:ReplayCheckpoint|undefined,restoringSession=false,failedRestore:ReplayCheckpoint|undefined
  function bindJournal(restored?:PaperRecord){
    journalTracker?.dispose()
    account.onChange=undefined
    journalTracker=deps.journal?.track(account,()=>symbol.value?{mode:'replay',sessionId:sessionId.value,symbol:symbol.value,timeframe:timeframe.value}:undefined,restored,now.value)
    const listener=account.onChange as ReplayAccount['onChange']
    account.onChange=change=>{listener?.(change);changed()}
  }
  bindJournal()
  function changed(){
    if(loading.value||restoringSession||stepBusy)return
    lastCheckpoint=active.value&&symbol.value?{version:1,symbol:symbol.value.id,timeframe:timeframe.value,cellId:cellId.value,time:now.value,sessionId:sessionId.value,synchronized:synchronized.value,stepInterval:stepInterval.value,speed:speed.value,amount:amount.value,account:account.snapshot(),journalRecordId:journalTracker?.recordId}:failedRestore
    deps.changed?.()
  }
  const stopPreferences=watch([amount,speed,stepInterval],changed)
  const minimum=computed(()=>{
    const info=symbol.value??deps.symbols.value.find(info=>info.id===fromVela(deps.workspace.value?.active.symbol??''))
    let earliest=Number(info?.metadata?.history_start)
    const days=info?Number((info.metadata?.intraday_retention_days as Record<string,number>|undefined)?.[replaySourceTimeframe(info)]):NaN
    if(['stock','etf'].includes(info?.market??'')&&Number.isFinite(days)&&days>0)earliest=Math.max(Number.isFinite(earliest)?earliest:0,Date.now()-days*86400000)
    return Number.isFinite(earliest)?new Date(earliest).toISOString().slice(0,10):String(info?.metadata?.launch_date??'1800-01-01')
  })
  const candleOffset = (tf: string): number => Number((symbol.value?.metadata?.candle_offset_ms as Record<string, number> | undefined)?.[tf]) || 0
  const periodStart = (at: number, tf: string) => candleStart(at, tf, candleOffset(tf))
  const periodEnd = (at: number, tf: string) => candleEnd(at, tf, candleOffset(tf))
  const aggregateMinute = (previous: ChartBar | undefined, minute: ChartBar, tf: string,bounds?:{time:number;closeTime:number}) => aggregateSource(previous, minute, tf, candleOffset(tf),bounds)
  const calendarBounds=new Map<string,{time:number;closeTime:number}>()
  async function replayBounds(info:ChartSymbol,tf:string,at:number,signal:AbortSignal){
    if(!['stock','etf'].includes(info.market)||!/[dwM]$/.test(tf))return undefined
    const key=info.id+'|'+tf+'|'+candleStart(at,tf),cached=calendarBounds.get(key)
    if(cached)return cached
    const bounds=await chartApi.intervalWindow(info.id,tf,at,signal)
    if(signal.aborted)throw new DOMException('Replay changed','AbortError')
    calendarBounds.set(key,bounds)
    while(calendarBounds.size>512)calendarBounds.delete(calendarBounds.keys().next().value!)
    return bounds
  }
  let target: Vela | undefined, history: ChartBar[] = [], buffer: ChartBar[] = [], offset = 0
  let nextSource = 0, ceiling = 0, generation = 0, abort = new AbortController(), disposed = false
  let fetchAhead: Promise<void> | undefined, busy = false, anchor = 0, providerName = '', failedStart: number | 'random' | undefined
  let prefetchFailed = false
  let failedStartAutoplay = false
  let viewEpoch = 0, viewAbort: AbortController | undefined, switchingView = false, failedTimeframe: string | undefined
  let advancing: Promise<void> = Promise.resolve()
  const sourceHistory = new Map<number, ChartBar>()
  let playbackTimer: ReturnType<typeof setTimeout> | undefined
  const actualTime = () => active.value ? now.value : undefined
  const roundedPrice = (price: number) => {
    const tick = Number(symbol.value?.metadata?.mintick) || 0.00000001
    return Number((Math.round(price / tick) * tick).toPrecision(12))
  }
  const hasOrder = computed(() => !!(account.draft || account.pending || account.position))
  const peers=createReplayPeers({workspace:()=>deps.workspace.value,symbols:()=>deps.symbols.value,owner:()=>target,now:()=>now.value,active:()=>active.value,enabled:()=>synchronized.value,
    view:(info,tf,at,signal)=>viewHistory(tf,at,generation,signal,info),
    bounds:replayBounds,
    chunk:(info,tf,cursor,signal)=>fetchChunk(cursor,generation,signal,info,tf,ceiling,200),
    past:async(info,tf,range,signal)=>{const data=await chartApi.replayBars({symbol:info.id,timeframe:tf,end:Math.min((range.to??now.value)+1,now.value),limit:Math.min(range.limit??1000,1000)},signal);return data.bars.filter(bar=>bar.closed&&bar.closeTime<=now.value)},
  })
  function place(side: Side, kind: OrderKind, price = account.price, protection: OrderProtection = {}) {
    if (!active.value || loading.value) return false
    if (deps.journal && (!deps.journal.available.value || deps.journal.error.value)) { error.value = deps.journal.error.value || cw('browserStorageUnavailable'); return false }
    const entryPrice = kind === 'market' ? account.price : roundedPrice(price)
    const lot=Number(symbol.value?.metadata?.mincontract)
    const quantity = account.position?.side===-side?quantityForAmount(amount.value,entryPrice,lot,account.pointValue):quantityForOrder(amount.value,side,kind,entryPrice,account.price,account.costs,account.margin,lot,undefined,account.pointValue)
    const placed = account.place(side, kind, entryPrice, quantity, now.value, protection)
    error.value = placed ? '' : cw(account.lastError || 'replayInvalidOrder')
    return placed
  }
  function clearPlayback() { clearTimeout(playbackTimer);playbackTimer=undefined }
  function schedule() {
    clearPlayback()
    if (!playing.value || busy || stepBusy || switchingView || loading.value || !active.value || ended.value) return
    playbackTimer=setTimeout(()=>{playbackTimer=undefined;void advanceStep()},clock.delay(performance.now()))
  }
  function pause() { cancelStep=true;clearPlayback();clock.pause(performance.now());playing.value=false }
  function report(cause: unknown) { pause();error.value = cause instanceof Error ? cause.message : String(cause) }
  async function fetchChunk(cursor: number, epoch: number, signal: AbortSignal, info: ChartSymbol, tf: string, cutoff = ceiling, limit = 1000) {
    while (cursor < cutoff) {
      const end = Math.min(cutoff, cursor + limit * periodDuration(tf))
      const result = await chartApi.replayBars({ symbol: info.id, timeframe: tf, start: cursor, end, limit }, signal)
      if (epoch !== generation || disposed) return { bars: [] as ChartBar[] }
      const bars = result.bars, coverage = result.replay_coverage
      if (coverage?.complete === false) throw new ReplayHistoryUnavailable(cw('replayGap'))
      const knownClosure = (from: number, to: number) => {
        if (from === to || coverage?.sparse) return true
        let checked = from
        for (const range of coverage?.non_trading_ranges ?? []) {
          if (range.start > checked) break
          if (range.end > checked) checked = range.end
          if (checked >= to) return true
        }
        return false
      }
      for (let i = 0; i < bars.length; i++) {
        const b = bars[i]!, prior = bars[i - 1]
        if (b.time < cursor || b.closeTime > end || !b.closed ||
            ![b.open, b.high, b.low, b.close, b.volume ?? 0].every(Number.isFinite) ||
            b.open <= 0 || b.low <= 0 || b.low > Math.min(b.open, b.close) || b.high < Math.max(b.open, b.close) || (b.volume ?? 0) < 0 ||
            prior && b.time <= prior.time || ['1s','1m'].includes(tf) && !knownClosure(prior?.closeTime ?? cursor, b.time))
          throw new ReplayHistoryUnavailable(cw('replayGap'))
      }
      if (!bars.length && coverage?.complete && coverage.next_start != null && coverage.next_start > cursor) {
        if (coverage.next_start >= cutoff) return { bars, nextStart: cutoff, exhausted: true }
        cursor = coverage.next_start
        continue
      }
      if (tf === sourceStep.value && info.id === symbol.value?.id) {
        for (const bar of bars) sourceHistory.set(bar.time, bar)
        if (sourceHistory.size > 10000) {
          const times = [...sourceHistory.keys()].sort((left, right) => left - right)
          for (const time of times.slice(0, sourceHistory.size - 10000)) sourceHistory.delete(time)
        }
      }
      return { bars, nextStart: coverage?.next_start == null ? undefined : Math.min(cutoff, coverage.next_start) }
    }
    return { bars: [] as ChartBar[], exhausted: true, nextStart: cutoff }
  }
  async function prefetch() {
    if (fetchAhead) return fetchAhead
    const epoch = generation, cursor = nextSource, info = symbol.value!, tf = sourceStep.value, signal = abort.signal
    const operation = (async () => {
      const chunk = await fetchChunk(cursor, epoch, signal, info, tf), rows = chunk.bars
      if (epoch !== generation || disposed) return
      buffer = [...buffer.slice(offset), ...rows]; offset = 0
      if (rows.length || chunk.exhausted) nextSource = chunk.nextStart ?? rows[rows.length - 1]!.closeTime
      else if (cursor < ceiling) throw new Error(cw('replayGap'))
    })()
    prefetchFailed = false
    fetchAhead = operation
    try { await operation } finally { if (fetchAhead === operation) fetchAhead = undefined }
  }
  const provider: DataProvider = {
    resolveSymbolIcon: descriptor => catalogSymbolIcon(deps.symbols.value, descriptor.ticker),
    listSymbols: async () => deps.symbols.value.map(s => ({ ticker: s.id, description: s.name })),
    getSymbolInfo: async ticker => {
      const info = deps.symbols.value.find(s => s.id === fromVela(ticker)) ?? symbol.value!
      return { ...info.metadata, ticker: info.symbol, tickerid: velaSymbol(info.id), currency: info.currency,
        timezone: info.timezone, session: info.session }
    },
    getBars: async (_ticker: string, _tf: string, range: BarRange) => {
      const epoch = generation, view = viewEpoch
      const tf = timeframes[_tf] ?? _tf
      if (fromVela(_ticker) !== symbol.value!.id || tf !== timeframe.value) {
        const query: Record<string, string | number> = { symbol: fromVela(_ticker), timeframe: tf,
          end: Math.min(range.to ?? now.value, now.value), limit: Math.min(range.limit ?? 1000, 1000) }
        if (range.from !== undefined) query.start = range.from
        const result = await chartApi.replayBars(query, abort.signal)
        return epoch === generation && view === viewEpoch ? result.bars.filter(b => b.closeTime <= now.value) : []
      }
      if (range.to !== undefined && history.length && range.to <= history[0]!.time) {
        const result = await chartApi.replayBars({ symbol: symbol.value!.id, timeframe: timeframe.value,
          end: Math.min(range.to + 1, now.value), limit: Math.min(range.limit ?? 1000, 1000) }, abort.signal)
        if (epoch !== generation || view !== viewEpoch) return []
        history = [...new Map([...result.bars, ...history].map(b => [b.time, b])).values()].sort((a, b) => a.time - b.time)
      }
      const rows = history.filter(b => (range.from === undefined || b.time >= range.from) && (range.to === undefined || b.time <= range.to))
      return range.limit ? rows.slice(-range.limit) : rows
    },
    getBarsProgressive: async (ticker, value, range, onBatch, opts) => {
      const epoch = generation, view = viewEpoch, tf = timeframes[value] ?? value
      if (fromVela(ticker) !== symbol.value!.id || tf !== timeframe.value || range.from !== undefined || range.to !== undefined)
        return provider.getBars(ticker, value, range)
      const signal = opts?.signal ?? abort.signal
      const current = () => epoch === generation && view === viewEpoch && !disposed && !signal.aborted
      const limit = range.limit ?? 1000
      if (history.length && current()) onBatch(history.slice(-limit))
      while (current() && history.length > 0 && history.length < limit) {
        const oldest = history[0]!.time
        const result = await chartApi.replayBars({ symbol: symbol.value!.id, timeframe: tf, end: oldest,
          limit: Math.min(1000, limit - history.length) }, signal)
        if (!current()) return []
        const older = result.bars.filter(bar => bar.closed && bar.closeTime <= oldest && bar.time < oldest)
        if (!older.length) break
        history = [...new Map([...older, ...history].map(bar => [bar.time, bar])).values()].sort((a,b) => a.time-b.time)
        onBatch(history.slice(-limit))
      }
      return current() ? history.slice(-limit) : []
    },
    subscribe: (_ticker, _tf, cb) => { listeners.add(cb); return () => { listeners.delete(cb) } },
  }
  async function randomDate(info: ChartSymbol, tf: string, signal: AbortSignal, excluded: Set<number>) {
    const upper = periodStart(Date.now(), replaySourceTimeframe(info))
    // Monthly history covers the instrument's lifetime without downloading minute history.
    const monthly = info.timeframes.includes('1M')
    const minuteRetention = Number((info.metadata?.intraday_retention_days as Record<string,number> | undefined)?.['1m'])
    const earliest = minuteRetention > 0 ? upper - (minuteRetention - 1) * 86400000 : 0
    const overview = await chartApi.replayBars({ symbol: info.id, timeframe: monthly && !earliest ? '1M' : '1d', end: upper,
      limit: 1000, ...(earliest ? { start: earliest } : monthly ? { start: 0 } : {}) }, signal)
    const known = overview.bars.filter(bar => bar.closed && bar.closeTime < upper)
    const spans = monthly && !earliest ? known.map(bar => ({ from: bar.time, to: bar.closeTime })) : []
    if (monthly && !earliest && known.length && known[known.length-1]!.closeTime < upper)
      spans.push({ from: known[known.length-1]!.closeTime, to: upper })
    for(let attempt=0;attempt<6;attempt++){
      if(signal.aborted)throw new DOMException('Aborted','AbortError')
      const span=spans[Math.floor(Math.random()*spans.length)]
      const result=span?await chartApi.replayBars({symbol:info.id,timeframe:'1d',start:span.from,end:span.to,limit:1000},signal):
        monthly&&!earliest?await chartApi.replayBars({symbol:info.id,timeframe:'1d',end:upper,limit:1000},signal):overview
      const first=result.bars[0]
      if(!first)continue
      // Start after a known trading day, leaving both prior context and unrevealed history.
      const dates=result.bars.filter(bar=>bar.closed&&bar.closeTime<upper&&periodStart(bar.closeTime,tf)>=periodEnd(first.time,tf)&&!excluded.has(periodStart(bar.closeTime,tf)))
      if(dates.length)return dates[Math.floor(Math.random()*dates.length)]!.closeTime
    }
    throw new ReplayHistoryUnavailable(cw('replayRandomUnavailable'))
  }
  async function start(date: number | 'random', autoplay = date === 'random', options:{exact?:boolean}={}) {
    const cell = deps.workspace.value?.active
    if (!cell || loading.value || (date !== 'random' && !Number.isFinite(date))) return
    if(isTickTimeframe(cell.timeframe)){error.value=cw('tickReplayUnavailable');return}
    pause(); error.value = ''; loading.value = true
    viewEpoch++;viewAbort?.abort();switchingView=false;failedTimeframe=undefined
    failedStart = date
    failedStartAutoplay = autoplay
    const epoch = ++generation
    abort.abort(); abort = new AbortController(); fetchAhead = undefined; prefetchFailed = false
    sourceHistory.clear()
    const info = deps.symbols.value.find(s => s.id === fromVela(cell.symbol))!
    const tf = timeframes[cell.timeframe] ?? cell.timeframe, base = replaySourceTimeframe(info)
    ceiling = periodStart(Date.now(), base)
    try {
      const signal = abort.signal, excluded = new Set<number>()
      const prepare = async (chosen: number) => {
        let startAt = candleStart(chosen, options.exact?base:tf, Number((info.metadata?.candle_offset_ms as Record<string, number> | undefined)?.[options.exact?base:tf]) || 0)
        if(!options.exact&&['index','stock','etf'].includes(info.market)&&!tf.endsWith('M')&&periodDuration(tf)<86400000&&chartApi.intervalWindow)startAt=(await chartApi.intervalWindow(info.id,tf,chosen,signal)).time
        if (startAt >= ceiling) throw new Error(cw('replayPastDate'))
        failedStart = startAt
        // The bounded history endpoint fills cache gaps from the venue before returning.
        const [past, future] = await Promise.all([
          chartApi.replayBars({ symbol: info.id, timeframe: tf, end: startAt, limit: Math.min(cell.chart.market.bars ?? 1000, 200) }, signal),
          fetchChunk(startAt, epoch, signal, info, base, ceiling, 200),
        ])
        const history = past.bars.filter(bar => bar.closed && bar.closeTime <= startAt)
        if (!future.bars.length || !history.length) throw new ReplayHistoryUnavailable(cw('replayNoData'))
        if (['index','stock','etf'].includes(info.market)&&!options.exact) startAt = future.bars[0]!.time
        return { startAt, past: history, future: future.bars, nextStart: future.nextStart }
      }
      let prepared: Awaited<ReturnType<typeof prepare>> | undefined
      if (date !== 'random') prepared = await prepare(date)
      else {
        for (let attempt = 0; attempt < 6 && !prepared; attempt++) {
          if (signal.aborted || epoch !== generation || disposed) return
          let chosen: number
          try { chosen = await randomDate(info, tf, signal, excluded) }
          catch (cause) { if (cause instanceof ReplayHistoryUnavailable) break; throw cause }
          excluded.add(periodStart(chosen, tf))
          try { prepared = await prepare(chosen) }
          catch (cause) { if (!(cause instanceof ReplayHistoryUnavailable)) throw cause }
        }
        if (!prepared && !signal.aborted && epoch === generation && !disposed) {
          // Coarse history can predate minute coverage; verify a recent source chunk as fallback.
          const recent = await chartApi.replayBars({ symbol: info.id, timeframe: base, end: ceiling, limit: 1000 }, signal)
          const dates = [...new Set(recent.bars.filter(bar => bar.closed && bar.closeTime <= ceiling)
            .map(bar => periodStart(bar.time, tf)))].filter(date => !excluded.has(date))
          for (let attempt = 0; attempt < 6 && dates.length && !prepared; attempt++) {
            if (signal.aborted || epoch !== generation || disposed) return
            const chosen = dates.splice(Math.floor(Math.random() * dates.length), 1)[0]!
            try { prepared = await prepare(chosen) }
            catch (cause) { if (!(cause instanceof ReplayHistoryUnavailable)) throw cause }
          }
        }
        if (!prepared) { failedStart = 'random'; throw new ReplayHistoryUnavailable(cw('replayRandomUnavailable')) }
      }
      if (epoch !== generation || disposed) return
      const { startAt, past, future, nextStart } = prepared
      const settings = {...readCosts(info),mode:undefined}
      const settlements = settings.funding ? await loadFundingHistory(info, startAt, ceiling, signal) : []
      if (epoch !== generation || disposed) return
      await peers.clear()
      if (target && target !== cell.chart) await leaveChart()
      target = cell.chart; symbol.value = info; timeframe.value = tf; sourceStep.value = base; cellId.value = cell.id
      history = past; buffer = future; offset = 0; nextSource = nextStart ?? future[future.length - 1]!.closeTime
      if(options.exact)history=await viewHistory(tf,startAt,epoch,signal)
      if(epoch!==generation||disposed)return
      for (const bar of future) sourceHistory.set(bar.time, bar)
      journalTracker?.finish(now.value)
      account.reset(['index','stock','etf'].includes(info.market)&&future[0]!.time===startAt ? future[0]!.open : history[history.length - 1]!.close)
      account.pointValue=Number(info.metadata?.pointvalue??1)
      account.costs = settings;account.margin=readMargin(info);fundingRates = settlements; fundingIndex = 0; costError.value = ''
      now.value = startAt; clock.reset(performance.now()); active.value = open.value = true; ended.value = false; picking.value = false
      const oldProvider = providerName
      // Each start owns a cache identity, so rewinding cannot reuse revealed future bars.
      providerName = 'replay' + Date.now() + epoch
      sessionId.value = providerName
      target.data.registerProvider(providerName, provider)
      await target.data.ready()
      target.renderer.setWallClock({ onTick: cb => { pulses.add(cb); cb(now.value); return () => { pulses.delete(cb) } } })
      await target.setMarket({ symbol: providerName + ':' + info.id, timeframe: cell.timeframe, data: undefined })
      if (oldProvider) target.data.unregisterProvider?.(oldProvider)
      if (epoch !== generation) return
      await peers.reconcile()
      failedStart = undefined
      // Playback starts with a small verified buffer; the larger next page
      // fills in the background before fast playback reaches its boundary.
      if (nextSource < ceiling) void prefetch().catch(() => { if (epoch === generation) prefetchFailed = true })
    } catch (cause) { if (epoch === generation && !disposed) {if(synchronized.value&&active.value){await exit();open.value=true}report(cause)} }
    finally {
      if (epoch === generation) {
        loading.value = false
        changed()
        if(autoplay&&active.value&&!error.value)play()
      }
    }
  }
  const startRandom=()=>start('random')
  async function partialHistory(tf: string, at: number, epoch: number, signal: AbortSignal, info=symbol.value!,since?:number) {
    const start=(time:number,period:string)=>candleStart(time,period,Number((info.metadata?.candle_offset_ms as Record<string,number>|undefined)?.[period])||0)
    const closingTime=(time:number,period:string)=>candleEnd(time,period,Number((info.metadata?.candle_offset_ms as Record<string,number>|undefined)?.[period])||0)
    const boundary = since??start(at, tf), base = replaySourceTimeframe(info), cutoff = start(at, base)
    if (boundary >= cutoff) return []
    const known = (info.id===symbol.value?.id?[...sourceHistory.values()]:[]).filter(bar => bar.time >= boundary && bar.closeTime <= cutoff)
      .sort((left, right) => left.time - right.time)
    if (known.length && known[0]!.time === boundary && known[known.length-1]!.closeTime === cutoff &&
        (base === '1d' || known.every((bar, i) => i === 0 || bar.time === known[i-1]!.closeTime))) return known
    // Assemble only candles already closed at the replay clock. Whole days or
    // hours need one OHLCV each; the unfinished remainder uses real finer bars.
    const steps = (['index','stock','etf'].includes(info.market) ? [base] : ['1d', '4h', '1h', '30m', '15m', '5m', '1m','1s']).filter(period =>
      info.timeframes.includes(period) && periodDuration(period) >= periodDuration(base))
    if (!steps.includes(base)) steps.push(base)
    const requests: { cursor: number; timeframe: string; end: number; limit: number }[] = []
    let cursor = boundary
    while (cursor < cutoff) {
      const period = steps.find(period => start(cursor, period) === cursor && closingTime(cursor, period) <= cutoff) ?? base
      const size = periodDuration(period), limit = Math.min(1000, Math.floor((cutoff - cursor) / size))
      if (!limit) break
      const end = cursor + limit * size
      requests.push({ cursor, timeframe: period, end, limit }); cursor = end
    }
    const batches: ChartBar[][] = new Array(requests.length)
    let index = 0
    await Promise.all(Array.from({ length: Math.min(3, requests.length) }, async () => {
      while (index < requests.length && !signal.aborted && epoch === generation) {
        const current = index++, request = requests[current]!
        batches[current] = (await fetchChunk(request.cursor, epoch, signal, info, request.timeframe, request.end, request.limit)).bars
        const rows = batches[current]!
        if (base !== '1d' && !['index', 'stock', 'etf', 'alpha', 'web3'].includes(info.market) && (rows[0]?.time !== request.cursor || rows[rows.length-1]?.closeTime !== request.end ||
            rows.some((bar, i) => i > 0 && bar.time !== rows[i-1]!.closeTime)))
          throw new ReplayHistoryUnavailable(cw('replayGap'))
      }
    }))
    return batches.flat()
  }
  async function viewHistory(tf: string, at: number, epoch: number, signal: AbortSignal, info=symbol.value!) {
    const offset=Number((info.metadata?.candle_offset_ms as Record<string,number>|undefined)?.[tf])||0
    let boundary = candleStart(at, tf, offset)
    if(['index','stock','etf'].includes(info.market)&&!tf.endsWith('M')&&periodDuration(tf)<86400000&&chartApi.intervalWindow)boundary=(await chartApi.intervalWindow(info.id,tf,at,signal)).time
    const [past, partial] = await Promise.all([
      chartApi.replayBars({ symbol: info.id, timeframe: tf, end: boundary,
        limit: Math.min(target?.market.bars ?? 1000, 200) }, signal),
      partialHistory(tf, at, epoch, signal, info,boundary),
    ])
    const rows = past.bars.filter(bar => bar.closed && bar.closeTime <= Math.min(boundary,at))
    let forming: ChartBar | undefined
    const bounds=partial.length?await replayBounds(info,tf,partial[0]!.time,signal):undefined
    for (const bar of partial) forming = aggregateSource(forming, bar, tf, offset,bounds)
    if (forming) rows.push(forming)
    if (!rows.length) throw new Error(cw('replayNoData'))
    return rows
  }
  async function preloadTimeframe(value: string, signal: AbortSignal) {
    const tf = timeframes[value] ?? value
    if (!active.value || loading.value || tf === timeframe.value || !supportsTimeframe(symbol.value,tf)) return
    await viewHistory(tf, now.value, generation, signal)
  }
  /** Rebuild the chart view without seeking the replay or touching its trading account. */
  async function setTimeframe(value: string) {
    const chart = target, tf = timeframes[value] ?? value
    if (!active.value || !chart || (!switchingView && tf === timeframe.value)) return
    const epoch = generation, view = ++viewEpoch
    viewAbort?.abort();const controller = viewAbort = new AbortController()
    const current = () => epoch === generation && view === viewEpoch && !disposed && target === chart
    switchingView = true;loading.value = true;error.value = '';failedTimeframe = value
    // Preserve the user's play/pause choice and the remaining delay until the next candle.
    clearPlayback();clock.pause(performance.now())
    await advancing
    if (!current()) return
    loading.value = true
    const previous = { timeframe: timeframe.value, history }
    let committed = false
    try {
      const rows = await viewHistory(tf, now.value, epoch, controller.signal)
      if (!current()) return
      history = rows;timeframe.value = tf;committed = true
      await chart.setMarket({ timeframe: value })
      await deps.settled?.()
      if (current()) failedTimeframe = undefined
    } catch (cause) {
      if (current()) {
        if (committed) {
          history = previous.history;timeframe.value = previous.timeframe
          const oldValue = Object.keys(timeframes).find(key => timeframes[key] === previous.timeframe) ?? previous.timeframe
          await chart.setMarket({ timeframe: oldValue })
        }
        if (current()) report(cause)
      }
    } finally {
      if (current()) {
        switchingView = false;loading.value = false;changed()
        if (playing.value) {clock.play(performance.now());schedule()}
      }
    }
  }
  async function leaveChart() {
    const chart = target; target = undefined
    if (chart) {
      chart.renderer.setWallClock(null)
      await chart.setMarket({ symbol: velaSymbol(symbol.value!.id), data: undefined })
      if (providerName) chart.data.unregisterProvider?.(providerName)
    }
    listeners.clear(); pulses.clear(); providerName = ''
  }
  async function exit() {
    failedRestore=undefined;lastCheckpoint=undefined
    journalTracker?.finish(now.value)
    viewEpoch++;viewAbort?.abort();switchingView=false;failedTimeframe=undefined
    pause(); generation++; abort.abort(); fetchAhead = undefined; loading.value = false
    active.value = picking.value = open.value = false
    await peers.clear()
    try{await deps.journal?.flush?.()}catch(cause){report(cause)}
    try { await leaveChart() } catch (cause) { if (!disposed) error.value = String(cause) }
    changed()
  }
  function emitBar(bar: ChartBar,bounds?:{time:number;closeTime:number}) {
    const previous = history[history.length - 1]
    const next = aggregateMinute(previous, bar, timeframe.value,bounds)
    if (previous?.time === next.time) history[history.length - 1] = next
    else history.push(next)
    for (const cb of listeners) cb(next)
  }
  async function advanceOne() {
    if (busy || switchingView || !active.value || loading.value || ended.value) return
    clearPlayback();clock.pause(performance.now())
    busy = processing.value = true
    let finish!: () => void
    advancing = new Promise<void>(resolve => { finish = resolve })
    const epoch = generation
    try {
      let bar = buffer[offset]
      if (!bar && nextSource < ceiling) {
        loading.value = true
        try { await prefetch() } finally { if (epoch === generation) loading.value = switchingView }
        if (epoch !== generation || switchingView) return
        bar = buffer[offset]
      }
      if (!bar) { ended.value = true;pause();return }
      // Exactly one historical source candle: no elapsed-time catch-up or earlier wick reuse.
      const pendingPeers=peers.prepare(bar.closeTime)
      const commitPeers=typeof pendingPeers==='function'?pendingPeers:await pendingPeers
      const bounds=['stock','etf'].includes(symbol.value!.market)&&/[dwM]$/.test(timeframe.value)?await replayBounds(symbol.value!,timeframe.value,bar.time,abort.signal):undefined
      if(epoch!==generation)return
      now.value = bar.closeTime;account.consume(bar);offset++;emitBar(bar,bounds);commitPeers()
      while (fundingRates[fundingIndex] && fundingRates[fundingIndex]!.time <= now.value) account.applyFunding(fundingRates[fundingIndex++]!)
      account.checkMargin(now.value)
      for (const callback of sourceListeners) callback({ sessionId: sessionId.value, symbolId: symbol.value!.id, bar })
      await deps.settled?.()
      if (epoch !== generation) return
      changed()
      if (buffer.length - offset < Math.max(250, Math.min(1500, speed.value * 3)) && nextSource < ceiling && !fetchAhead && !prefetchFailed)
        void prefetch().catch(() => { if (epoch === generation) prefetchFailed = true })
    } catch (cause) { if (epoch === generation) report(cause) }
    finally {
      busy = processing.value = false
      if (epoch === generation) {
        clock.reset(performance.now())
        if (playing.value && !switchingView) { clock.play(performance.now());schedule() }
      }
      finish()
    }
  }
  function play() {
    if (!active.value || loading.value || ended.value) return
    error.value = '';playing.value = true
    if (!busy) { clock.play(performance.now());schedule() }
  }
  function setSpeed(value: number) { clock.setSpeed(value, performance.now());speed.value = value;schedule() }
  async function advanceStep(){
    if(stepBusy||!active.value||loading.value||switchingView||ended.value)return
    stepBusy=true;cancelStep=false;let done!:()=>void;stepSettled=new Promise(resolve=>{done=resolve})
    const tf=stepInterval.value==='source'?sourceStep.value:stepInterval.value,until=periodEnd(now.value,tf)
    try{do{const before=now.value;await advanceOne();if(now.value===before||error.value)break}while(now.value<until&&active.value&&!cancelStep&&!switchingView&&!ended.value)}
    finally{stepBusy=false;changed();done();if(playing.value)schedule()}
  }
  async function step() { pause();await advanceStep() }
  async function retry() { error.value = ''; if(failedRestore)await restoreSession(failedRestore);else if (failedTimeframe !== undefined) await setTimeframe(failedTimeframe); else if (failedStart !== undefined) await start(failedStart, failedStartAutoplay); else await step() }
  const timer = setInterval(() => {
    if (!active.value) return
    if (performance.now() - anchor >= 250) { anchor = performance.now(); for (const cb of pulses) cb(now.value) }
  }, 50)
  const visibility = () => { if (document.hidden) pause() }
  document.addEventListener('visibilitychange', visibility)
  function dispose() { stopPreferences();stopReplayPreferences();journalTracker?.finish(now.value); journalTracker?.dispose();account.onChange=undefined;disposed = true; pause(); generation++; viewEpoch++;viewAbort?.abort();abort.abort();void peers.dispose();clearInterval(timer); document.removeEventListener('visibilitychange', visibility); listeners.clear(); pulses.clear(); sourceListeners.clear() }
  async function setSynchronized(value:boolean){pause();await advancing;synchronized.value=value;loading.value=true;try{await peers.reconcile()}catch(cause){synchronized.value=false;await peers.clear();report(cause)}finally{loading.value=false;changed()}}
  async function reconcileLayout(){
    if(!active.value)return
    pause();await advancing;loading.value=true
    try{
      const cell=deps.workspace.value?.cells().find(cell=>cell.chart===target)??deps.workspace.value?.active;if(!cell)return
      if(cell.chart!==target){
        await peers.clear()
        if(target){try{target.renderer.setWallClock(null);target.data.unregisterProvider?.(providerName)}catch{}}
        target=cell.chart;cellId.value=cell.id;target.data.registerProvider(providerName,provider);await target.data.ready()
        target.renderer.setWallClock({onTick:callback=>{pulses.add(callback);callback(now.value);return()=>{pulses.delete(callback)}}})
        await target.setMarket({symbol:providerName+':'+symbol.value!.id,timeframe:Object.keys(timeframes).find(key=>timeframes[key]===timeframe.value)??timeframe.value,data:undefined})
      }
      await peers.reconcile()
    }catch(cause){synchronized.value=false;await peers.clear();report(cause)}
    finally{loading.value=false;changed()}
  }
  async function quiesce(){pause();await stepSettled;await advancing}
  async function restoreSession(payload:unknown){
    const saved=readReplayCheckpoint(payload)
    if(!saved||disposed||restoringSession||active.value)return
    restoringSession=true;lastCheckpoint=saved;failedRestore=saved
    try{
      await deps.journal?.ready
      const locks=typeof navigator!=='undefined'?await navigator.locks?.query():undefined
      if(locks?.held?.some(lock=>lock.name==='opentrading-paper-replay:'+saved.sessionId))throw new Error(cw('replayOwnedElsewhere'))
      const cell=deps.workspace.value?.cells().find(cell=>cell.id===saved.cellId)??deps.workspace.value?.active
      const info=deps.symbols.value.find(info=>info.id===saved.symbol)
      if(!cell||!info||!supportsTimeframe(info,saved.timeframe))throw new Error(cw('replayRestoreInvalid'))
      deps.workspace.value?.setActiveCell(cell.id)
      await cell.chart.setMarket({symbol:velaSymbol(info.id),timeframe:Object.keys(timeframes).find(key=>timeframes[key]===saved.timeframe)??saved.timeframe,data:undefined})
      synchronized.value=saved.synchronized
      await start(saved.time,false,{exact:true})
      if(!active.value||error.value)throw new Error(error.value||cw('replayRestoreInvalid'))
      sessionId.value=saved.sessionId;account.restore(saved.account);amount.value=saved.amount;setSpeed(saved.speed);stepInterval.value=saved.stepInterval??'source'
      const record=deps.journal?.records.value.find(record=>record.id===saved.journalRecordId&&record.sessionId===saved.sessionId)
      bindJournal(account.position||account.pending?record:undefined)
      failedRestore=undefined
    }catch(cause){failedRestore=saved;report(cause);open.value=true}
    finally{restoringSession=false;changed()}
  }
  return { open, active, loading, processing, playing, picking, error, now, speed, amount, capital, setInitialBalance, costs, setCosts, costError, ended, account, hasOrder, sourceStep, symbol, timeframe, cellId,
    actualTime, roundedPrice, place, start, startRandom, setTimeframe, preloadTimeframe, exit, pause, play, setSpeed, step, retry, dispose,margin,setMargin,
    get chart() { return target }, get visibleBars() { return history },
    synchronized,setSynchronized,reconcileLayout,quiesce,hasChart:(chart:Vela)=>target===chart||peers.has(chart),minimum,stepInterval,stepOptions,
    snapshot:()=>lastCheckpoint,restoreSession,
    sessionId, subscribeSourceBars(callback: (event: ReplaySourceBar) => void) { sourceListeners.add(callback); return () => { sourceListeners.delete(callback) } },
  }
}
export type WorkspaceReplay = ReturnType<typeof createWorkspaceReplay>
