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
      const retry = response.headers.get('Retry-After')
      const delay = retry == null ? 0 : /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()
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

// Only closed, contiguous inputs are reusable. Keep raw OHLCV, never Pine
// state, so each evaluation still uses its exact rolling start and end.
const fields = ['open','high','low','close','volume']
const localCache = {}
const maxAge = 24 * 60 * 60 * 1000
function pack(rows) {
  const data = new Float64Array(rows.length * fields.length)
  let i = 0
  for (const row of rows) for (const field of fields) data[i++] = row[field]
  return data
}

async function readWindow(payload, from, to, refreshFrom, cache) {
  const {symbol,api} = payload
  if (!api || payload.frozen || payload.series?.[symbol.id+'|1m']?.bars)
    return readClosed(payload, from, to)
  const key = JSON.stringify([api,symbol.id,symbol.exchange,symbol.market])
  const old = cache.value
  const now = Date.now()
  const hit = old?.key === key && old.from <= from && old.to <= to && old.to > from &&
    now >= old.observed && now - old.observed < maxAge &&
    old.data.length === (old.to-old.from)/minute*fields.length
  // Refresh the event-producing candles and overlap the last two seed
  // minutes. A revised overlap invalidates the older computation basis.
  const start = hit ? Math.max(from,Math.min(old.to-2*minute,refreshFrom)) : from
  let rows = await readClosed(payload,start,to)
  let observed = now
  if (start > from) {
    const n = (old.to-start)/minute
    let same = true
    for (let i=0; i<n; i++) {
      const row=rows[i], time=start+i*minute
      if (row?.time!==time) throw Error('动量警报需要连续的分钟行情，当前数据有缺口')
      const pos=(time-old.from)/minute*fields.length
      if (fields.some((field,j)=>old.data[pos+j]!==row[field])) same=false
    }
    if (!same) {
      rows=(await readClosed(payload,from,start)).concat(rows)
    } else {
      const prefix=[]
      let i=(from-old.from)/minute*fields.length
      for (let time=from; time<start; time+=minute) {
        prefix.push({time,closeTime:time+minute,closed:true,open:old.data[i++],high:old.data[i++],
          low:old.data[i++],close:old.data[i++],volume:old.data[i++]})
      }
      rows=prefix.concat(rows)
      observed=old.observed
    }
  }
  // Limit one retained window to the seed plus two monthly candles.
  // Replays, incomplete pages and late evaluations must not poison the head.
  if (rows.length && rows.length <= MOMENTUM_WARMUP/minute+62*1440 &&
      rows.length === (to-from)/minute && rows.every((row,i)=>row.closed && row.time===from+i*minute &&
        row.closeTime===row.time+minute && fields.every(field=>Number.isFinite(row[field]))) &&
      (old?.key!==key || old.to<=to || now-old.observed>=maxAge)) {
    cache.value={key,from,to,observed,data:pack(rows)}
  }
  return rows
}

export async function momentumAlertBars(payload, raw, after, timeframe, cache=localCache) {
  // Compress completed history only; keep every candle that can emit an
  // event so alertcondition bar indices, close times and IDs stay exact.
  const first = Math.max(0, Math.min(raw.length-1, historyIndex(raw, after)) - 1)
  const bars = raw.slice(first).map(row => ({...row, openTime:row.time}))
  const from = Math.max(0, bars[0].time - MOMENTUM_WARMUP)
  const direct = timeframe === '1m'
  const end = direct ? bars[0].time : bars.at(-1).closeTime
  if (end - from > 1000000 * minute) throw Error('动量警报待处理的分钟行情超过脚本上限')
  const minutes = await readWindow(payload, from, end, bars[0].time, cache)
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
