import { type Ref } from 'vue'
import { chartApi, type ChartBar, type ChartSymbol } from './api'
import { aggregateMinute as aggregateSource, periodStart as candleStart, periodEnd as candleEnd, periodDuration } from './replayModel'
import { cw } from './locale'
import { candleOffset, replaySourceTimeframe } from './intervals.mjs'

export class ReplayHistoryUnavailable extends Error {}

export function createReplayHistory(source: {
  symbol: Ref<ChartSymbol | undefined>
  sourceStep: Ref<string>
  current(epoch: number): boolean
  ceiling(): number
  visibleLimit(): number
}) {
  const { symbol, sourceStep } = source
  const sourceHistory = new Map<number, ChartBar>()
  const periodStart = (at: number, tf: string, info = symbol.value) => candleStart(at, tf, candleOffset(info, tf))
  const periodEnd = (at: number, tf: string, info = symbol.value) => candleEnd(at, tf, candleOffset(info, tf))
  const aggregateMinute = (previous: ChartBar | undefined, minute: ChartBar, tf: string,bounds?:{time:number;closeTime:number}) => aggregateSource(previous, minute, tf, candleOffset(symbol.value, tf), bounds)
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
  async function fetchChunk(cursor: number, epoch: number, signal: AbortSignal, info: ChartSymbol, tf: string, cutoff = source.ceiling(), limit = 1000) {
    while (cursor < cutoff) {
      const end = Math.min(cutoff, cursor + limit * periodDuration(tf))
      const result = await chartApi.replayBars({ symbol: info.id, timeframe: tf, start: cursor, end, limit }, signal)
      if (!source.current(epoch)) return { bars: [] as ChartBar[] }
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
  async function partialHistory(tf: string, at: number, epoch: number, signal: AbortSignal, info=symbol.value!,since?:number) {
    const boundary = since ?? periodStart(at, tf, info), base = replaySourceTimeframe(info), cutoff = periodStart(at, base, info)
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
      const period = steps.find(period => periodStart(cursor, period, info) === cursor && periodEnd(cursor, period, info) <= cutoff) ?? base
      const size = periodDuration(period), limit = Math.min(1000, Math.floor((cutoff - cursor) / size))
      if (!limit) break
      const end = cursor + limit * size
      requests.push({ cursor, timeframe: period, end, limit }); cursor = end
    }
    const batches: ChartBar[][] = new Array(requests.length)
    let index = 0
    await Promise.all(Array.from({ length: Math.min(3, requests.length) }, async () => {
      while (index < requests.length && !signal.aborted && source.current(epoch)) {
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
    const offset = candleOffset(info, tf)
    let boundary = candleStart(at, tf, offset)
    if(['index','stock','etf'].includes(info.market)&&!tf.endsWith('M')&&periodDuration(tf)<86400000&&chartApi.intervalWindow)boundary=(await chartApi.intervalWindow(info.id,tf,at,signal)).time
    const [past, partial] = await Promise.all([
      chartApi.replayBars({ symbol: info.id, timeframe: tf, end: boundary,
        limit: Math.min(source.visibleLimit(), 200) }, signal),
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
  async function initialHistory(info: ChartSymbol, tf: string, date: number | 'random', options: {
    exact?: boolean; limit: number; epoch: number; signal: AbortSignal
    onAttempt(date: number | 'random'): void
  }) {
    const { signal, epoch } = options
    const base = replaySourceTimeframe(info), ceiling = source.ceiling(), excluded = new Set<number>()
    const prepare = async (chosen: number) => {
      let startAt = periodStart(chosen, options.exact ? base : tf, info)
      if(!options.exact&&['index','stock','etf'].includes(info.market)&&!tf.endsWith('M')&&periodDuration(tf)<86400000&&chartApi.intervalWindow)startAt=(await chartApi.intervalWindow(info.id,tf,chosen,signal)).time
      if (startAt >= ceiling) throw new Error(cw('replayPastDate'))
      options.onAttempt(startAt)
      // The bounded history endpoint fills cache gaps from the venue before returning.
      const [past, future] = await Promise.all([
        chartApi.replayBars({ symbol: info.id, timeframe: tf, end: startAt, limit: Math.min(options.limit, 200) }, signal),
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
        if (signal.aborted || !source.current(epoch)) return
        let chosen: number
        try { chosen = await randomDate(info, tf, signal, excluded) }
        catch (cause) { if (cause instanceof ReplayHistoryUnavailable) break; throw cause }
        excluded.add(periodStart(chosen, tf))
        try { prepared = await prepare(chosen) }
        catch (cause) { if (!(cause instanceof ReplayHistoryUnavailable)) throw cause }
      }
      if (!prepared && !signal.aborted && source.current(epoch)) {
        // Coarse history can predate minute coverage; verify a recent source chunk as fallback.
        const recent = await chartApi.replayBars({ symbol: info.id, timeframe: base, end: ceiling, limit: 1000 }, signal)
        const dates = [...new Set(recent.bars.filter(bar => bar.closed && bar.closeTime <= ceiling)
          .map(bar => periodStart(bar.time, tf)))].filter(date => !excluded.has(date))
        for (let attempt = 0; attempt < 6 && dates.length && !prepared; attempt++) {
          if (signal.aborted || !source.current(epoch)) return
          const chosen = dates.splice(Math.floor(Math.random() * dates.length), 1)[0]!
          try { prepared = await prepare(chosen) }
          catch (cause) { if (!(cause instanceof ReplayHistoryUnavailable)) throw cause }
        }
      }
      if (!prepared) { options.onAttempt('random'); throw new ReplayHistoryUnavailable(cw('replayRandomUnavailable')) }
    }
    return prepared
  }
  return {
    initialHistory, periodStart, periodEnd, aggregateMinute, replayBounds, fetchChunk, viewHistory,
    clear: () => sourceHistory.clear(),
    remember: (bars: ChartBar[]) => { for (const bar of bars) sourceHistory.set(bar.time, bar) },
  }
}
