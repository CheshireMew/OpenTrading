import { computed, ref, type Ref } from 'vue'
import type { OHLCV, Vela } from '@luxalgo/vela'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { chartApi, type ChartBar, type ChartSymbol } from './api'
import { fromVela, velaSymbol, timeframes } from './provider'
import { periodDuration } from './replayModel'
import { cw } from './locale'
import type { PaperJournal } from './paperJournal'
import { createReplayPeers } from './replayPeers'
import { supportsTimeframe, replaySourceTimeframe, isTickTimeframe } from './intervals.mjs'
import { createReplayHistory } from './replayHistory'
import { createPlayback } from './replayPlayback'
import { replayProvider } from './replayProvider'
import { createReplayTrading } from './replayTrading'
import { createReplaySession } from './replayCheckpoint'

export type ReplaySourceBar = { sessionId: string; symbolId: string; bar: ChartBar }

export function createWorkspaceReplay(deps: { workspace: Ref<VelaWorkspace | undefined>; symbols: Ref<ChartSymbol[]>; settled?:()=>Promise<void>; changed?:()=>void; journal?: PaperJournal }) {
  const open = ref(false), active = ref(false), loading = ref(false), playing = ref(false), picking = ref(false)
  const processing = ref(false)
  const error = ref(''), now = ref(0), speed = ref(1), ended = ref(false)
  const listeners = new Set<(bar: OHLCV) => void>(), pulses = new Set<(now: number) => void>()
  const sourceListeners = new Set<(event: ReplaySourceBar) => void>()
  const sourceStep = ref('1m'), symbol = ref<ChartSymbol>(), timeframe = ref('5m'), cellId = ref('')
  const minimum=computed(()=>{
    const info=symbol.value??deps.symbols.value.find(info=>info.id===fromVela(deps.workspace.value?.active.symbol??''))
    let earliest=Number(info?.metadata?.history_start)
    const days=info?Number((info.metadata?.intraday_retention_days as Record<string,number>|undefined)?.[replaySourceTimeframe(info)]):NaN
    if(['stock','etf'].includes(info?.market??'')&&Number.isFinite(days)&&days>0)earliest=Math.max(Number.isFinite(earliest)?earliest:0,Date.now()-days*86400000)
    return Number.isFinite(earliest)?new Date(earliest).toISOString().slice(0,10):String(info?.metadata?.launch_date??'1800-01-01')
  })
  let target: Vela | undefined, history: ChartBar[] = [], buffer: ChartBar[] = [], offset = 0
  let nextSource = 0, ceiling = 0, generation = 0, abort = new AbortController(), disposed = false
  let fetchAhead: Promise<void> | undefined, busy = false, anchor = 0, providerName = '', failedStart: number | 'random' | undefined
  let prefetchFailed = false
  let failedStartAutoplay = false
  let viewEpoch = 0, viewAbort: AbortController | undefined, switchingView = false, failedTimeframe: string | undefined
  let advancing: Promise<void> = Promise.resolve()
  const reader = createReplayHistory({
    symbol, sourceStep, current: epoch => !disposed && epoch === generation,
    ceiling: () => ceiling, visibleLimit: () => target?.market.bars ?? 1000,
  })
  const { periodStart, periodEnd, aggregateMinute, replayBounds, fetchChunk, viewHistory } = reader
  const trading = createReplayTrading({
    journal: deps.journal, symbol, active, loading, error, now,
    get ceiling() { return ceiling }, get signal() { return abort.signal },
    pause: () => playback.pause(), changed: () => session.changed(),
  })
  const { account, amount, capital, setInitialBalance, costs, setCosts, costError, margin, setMargin,
    roundedPrice, place, hasOrder } = trading
  const session = createReplaySession({
    workspace: deps.workspace, symbols: deps.symbols, journal: deps.journal, changed: deps.changed,
    account, amount, symbol, timeframe, cellId, now, open, active, loading, error, speed,
    start, report, setSpeed: value => playback.setSpeed(value),
    get disposed() { return disposed }, stepping: () => playback.stepping,
  })
  const { sessionId, stepInterval, synchronized, changed, restoreSession } = session
  const stepOptions=computed(()=>[...new Set([...(symbol.value?.timeframes??[]),timeframe.value])].filter(tf=>sourceStep.value==='1d'||periodDuration(tf)<=86400000))
  const playback = createPlayback({
    active, loading, ended, playing, speed, now, error, stepInterval, sourceStep, advanceOne, periodEnd, changed,
    busy: () => busy, switchingView: () => switchingView,
  })
  const { play, pause, step, setSpeed } = playback
  const provider = replayProvider({
    symbols: deps.symbols, symbol, timeframe, now, listeners,
    get history() { return history }, set history(rows) { history = rows },
    get generation() { return generation }, get viewEpoch() { return viewEpoch },
    get disposed() { return disposed }, get signal() { return abort.signal },
  })
  const actualTime = () => active.value ? now.value : undefined
  const peers=createReplayPeers({workspace:()=>deps.workspace.value,symbols:()=>deps.symbols.value,owner:()=>target,now:()=>now.value,active:()=>active.value,enabled:()=>synchronized.value,
    view:(info,tf,at,signal)=>viewHistory(tf,at,generation,signal,info),
    bounds:replayBounds,
    chunk:(info,tf,cursor,signal)=>fetchChunk(cursor,generation,signal,info,tf,ceiling,200),
    past:async(info,tf,range,signal)=>{const data=await chartApi.replayBars({symbol:info.id,timeframe:tf,end:Math.min((range.to??now.value)+1,now.value),limit:Math.min(range.limit??1000,1000)},signal);return data.bars.filter(bar=>bar.closed&&bar.closeTime<=now.value)},
  })
  function report(cause: unknown) { pause();error.value = cause instanceof Error ? cause.message : String(cause) }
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
    reader.clear()
    const info = deps.symbols.value.find(s => s.id === fromVela(cell.symbol))!
    const tf = timeframes[cell.timeframe] ?? cell.timeframe, base = replaySourceTimeframe(info)
    ceiling = periodStart(Date.now(), base)
    try {
      const signal = abort.signal
      const prepared = await reader.initialHistory(info, tf, date, {
        epoch, signal, exact: options.exact, limit: cell.chart.market.bars ?? 1000,
        onAttempt: date => { if (epoch === generation) failedStart = date },
      })
      if (!prepared || epoch !== generation || disposed) return
      const { startAt, past, future, nextStart } = prepared
      const resetTrading = await trading.prepareTrading(info, startAt, signal)
      if (epoch !== generation || disposed) return
      await peers.clear()
      if (target && target !== cell.chart) await leaveChart()
      target = cell.chart; symbol.value = info; timeframe.value = tf; sourceStep.value = base; cellId.value = cell.id
      history = past; buffer = future; offset = 0; nextSource = nextStart ?? future[future.length - 1]!.closeTime
      if(options.exact)history=await viewHistory(tf,startAt,epoch,signal)
      if(epoch!==generation||disposed)return
      reader.remember(future)
      session.finish()
      resetTrading(['index','stock','etf'].includes(info.market)&&future[0]!.time===startAt ? future[0]!.open : history[history.length - 1]!.close)
      now.value = startAt; playback.reset(); active.value = open.value = true; ended.value = false; picking.value = false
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
    playback.hold()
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
        if (playing.value) {playback.resume()}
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
    session.exit()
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
    playback.hold()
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
      trading.settleFunding()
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
        playback.reset()
        if (playing.value && !switchingView) { playback.resume() }
      }
      finish()
    }
  }
  async function retry() { error.value = ''; if(session.failedRestore)await restoreSession(session.failedRestore);else if (failedTimeframe !== undefined) await setTimeframe(failedTimeframe); else if (failedStart !== undefined) await start(failedStart, failedStartAutoplay); else await step() }
  const timer = setInterval(() => {
    if (!active.value) return
    if (performance.now() - anchor >= 250) { anchor = performance.now(); for (const cb of pulses) cb(now.value) }
  }, 50)
  function dispose() { session.dispose();disposed = true; playback.dispose(); generation++; viewEpoch++;viewAbort?.abort();abort.abort();void peers.dispose();clearInterval(timer); listeners.clear(); pulses.clear(); sourceListeners.clear() }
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
  async function quiesce(){pause();await playback.settled();await advancing}
  return { open, active, loading, processing, playing, picking, error, now, speed, amount, capital, setInitialBalance, costs, setCosts, costError, ended, account, hasOrder, sourceStep, symbol, timeframe, cellId,
    actualTime, roundedPrice, place, start, startRandom, setTimeframe, preloadTimeframe, exit, pause, play, setSpeed, step, retry, dispose,margin,setMargin,
    get chart() { return target }, get visibleBars() { return history },
    synchronized,setSynchronized,reconcileLayout,quiesce,hasChart:(chart:Vela)=>target===chart||peers.has(chart),minimum,stepInterval,stepOptions,
    snapshot:session.snapshot,restoreSession,
    sessionId, subscribeSourceBars(callback: (event: ReplaySourceBar) => void) { sourceListeners.add(callback); return () => { sourceListeners.delete(callback) } },
  }
}
export type WorkspaceReplay = ReturnType<typeof createWorkspaceReplay>
