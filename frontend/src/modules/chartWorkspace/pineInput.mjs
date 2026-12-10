import {validatePineHistoryPage} from './pineHistory.mjs'
import {periodEnd, hasTradingSessions} from './intervals.mjs'

export const DEFAULT_INPUT_BUDGET = { bars: 250000, bytes: 64 * 1024**2 }
export function inputBudget(value = DEFAULT_INPUT_BUDGET) {
  let count = 0, bytes = 0
  return { add(bars, size) {
    count += bars.length; bytes += size ?? new TextEncoder().encode(JSON.stringify(bars)).byteLength
    if (count > value.bars || bytes > value.bytes) throw Error(`回测输入超过资源预算（${value.bars.toLocaleString()} 根 / ${Math.round(value.bytes/1024**2)} MiB），请缩短日期区间或使用更长周期`)
  } }
}

/** Fetch inside the worker: no full-series accumulation or cloning on the UI thread. */
export async function loadPineInput(request, api, progress = () => {}) {
  const bars = [], budget = inputBudget()
  let symbol, cursor = request.start
  while (cursor <= request.end) {
    const query = new URLSearchParams({symbol:request.symbol,timeframe:request.timeframe,start:String(cursor),end:String(request.end),limit:'1000'})
    let response = await fetch(api+'/bars?'+query)
    if (!response.ok) throw Error(`Market history unavailable (${response.status})`)
    let data = await response.json()
    if (hasTradingSessions(data.symbol) && !data.replay_coverage) {
      response = await fetch(api+'/replay/bars?'+query)
      if (!response.ok) throw Error(`Market history unavailable (${response.status})`)
      data = await response.json()
    }
    symbol = data.symbol
    if (!hasTradingSessions(symbol) && !['alpha','web3'].includes(symbol.market)) {
      const duration = periodEnd(request.start, request.timeframe) - request.start
      // Fixed intervals are exact for continuous markets; calendar intervals
      // are admitted by actual closed pages rather than an estimated month.
      if (!/M$/.test(request.timeframe) && (request.end-request.start)/duration > DEFAULT_INPUT_BUDGET.bars)
        throw Error(`回测输入超过 ${DEFAULT_INPUT_BUDGET.bars.toLocaleString()} 根，请缩短日期区间或使用更长周期`)
    }
    const {bars:batch,nextStart} = validatePineHistoryPage(data,{start:cursor,end:request.end,previous:bars.at(-1)})
    if (!batch.length) { if (nextStart != null && nextStart>cursor && nextStart<request.end) { cursor=nextStart; continue } break }
    budget.add(batch); bars.push(...batch); cursor=batch.at(-1).closeTime
    progress({phase:'loading',mode:'indeterminate',completed:bars.length,total:null,unit:'candles'})
  }
  if (!symbol || bars.length<2) throw Error('At least two closed candles are required')
  if (!hasTradingSessions(symbol) && !['alpha','web3'].includes(symbol.market) &&
      (bars[0].time>=periodEnd(request.start,request.timeframe)||periodEnd(bars.at(-1).closeTime,request.timeframe)<=request.end))
    throw Error('The requested history is incomplete')
  return {symbol,bars}
}
