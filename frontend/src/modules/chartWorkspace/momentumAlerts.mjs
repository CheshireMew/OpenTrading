import { minuteBars } from '../chartData/minutePage.mjs'
import { attachMomentumMinutes, MOMENTUM_WARMUP } from './momentumMinutes.mjs'
import { historyIndex } from './indicatorHistory.mjs'

const minute = 60000

// Alerts run in either the browser worker or the local Node worker. Both
// use only closed minutes, bounded by the last eligible primary candle.
async function readClosed(payload, from, to) {
  const {symbol, api} = payload
  const supplied = payload.series?.[symbol.id+'|1m']?.bars
  if (supplied) return supplied.filter(row => row.time >= from && row.closed && row.closeTime <= to)
  if (!api || payload.frozen) throw Error('动量警报缺少已收盘分钟行情')
  const compact = symbol.exchange === 'binance' && ['spot','usdm'].includes(symbol.market)
  const rows = []
  for (let start = from; start < to;) {
    const end = Math.min(to, start + (compact ? 20000 : 1000) * minute)
    const query = new URLSearchParams({symbol:symbol.id, start:String(start), end:String(end)})
    if (!compact) { query.set('timeframe','1m'); query.set('limit','1000') }
    const url = api + (compact ? '/minute-history?' : '/replay/bars?') + query
    let response = await fetch(url)
    for (let i=0; response.status===429 && i<3; i++) {
      await response.body?.cancel()
      const delay = Number(response.headers.get('Retry-After')) * 1000
      if (delay > 10000) break
      await new Promise(resolve => setTimeout(resolve, Math.max(500 * 2 ** i, delay || 0)))
      response = await fetch(url)
    }
    if (!response.ok) throw Error('动量警报分钟行情加载失败（HTTP ' + response.status + '）')
    const data = await response.json()
    if (compact) rows.push(...minuteBars(data, symbol.id, start, end))
    else {
      if (data.symbol.id !== symbol.id || data.timeframe !== '1m') throw Error('分钟行情品种或周期不匹配')
      rows.push(...data.bars.filter(row => row.closed && row.time >= start && row.closeTime <= end))
    }
    start = end
  }
  return rows
}

export async function momentumAlertBars(payload, raw, after, timeframe) {
  // Compress completed history only; keep every candle that can emit an
  // event so alertcondition bar indices, close times and IDs stay exact.
  const first = Math.max(0, Math.min(raw.length-1, historyIndex(raw, after)) - 1)
  const bars = raw.slice(first).map(row => ({...row, openTime:row.time}))
  const from = Math.max(0, bars[0].time - MOMENTUM_WARMUP)
  const direct = timeframe === '1m'
  const end = direct ? bars[0].time : bars.at(-1).closeTime
  if (end - from > 1000000 * minute) throw Error('动量警报待处理的分钟行情超过脚本上限')
  const minutes = await readClosed(payload, from, end)
  const required = bars[0].time - 92 * 86400000
  let next = required
  for (const row of minutes) {
    if (row.time < required) continue
    if (row.time !== next || row.closeTime !== next + minute) throw Error('动量警报需要连续的分钟行情，当前数据有缺口')
    next = row.closeTime
  }
  if (next !== end) throw Error('动量警报缺少最近的分钟行情或不足 92 天预热')
  attachMomentumMinutes(bars, minutes, true, direct)
  return bars
}
