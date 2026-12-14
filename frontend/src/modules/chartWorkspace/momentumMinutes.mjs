import { TIME_SERIES_MOMENTUM_SOURCE } from '../chartData/timeSeriesMomentum.mjs'
import { historyIndex, INDICATOR_RIGHT_PADDING } from './indicatorHistory.mjs'

// Only the bundled script is known to consume OHLC in a minute loop without
// depending on bar_index, the number of seed bars or their display timeframe.
const normalized = source => source.trim().replaceAll('\r\n', '\n')
const bundled = normalized(TIME_SERIES_MOMENTUM_SOURCE)
export const isMomentumStudy = source => typeof source === 'string' && normalized(source) === bundled
export const MOMENTUM_WARMUP = Number(bundled.match(/@opentrading-warmup-days (\d+)/)[1]) * 86400000
const bucket = Symbol('minute inputs')
const fields = ['time', 'open', 'high', 'low', 'close']

// Pad by candles on short periods and by elapsed time on longer ones. A
// fixed 500-bar pad alone would consume 9.6 years of weekly input.
export function momentumWindow(rows, range, duration) {
  if (!rows.length) return { rows: [] }
  const left = range?.left ?? rows[Math.max(0, rows.length - 200)].time
  const right = range?.right ?? rows.at(-1).time
  const first = Math.min(rows.length - 1, historyIndex(rows, left))
  const last = Math.min(rows.length - 1, historyIndex(rows, right))
  const pad = Math.min(INDICATOR_RIGHT_PADDING, Math.floor(14 * 86400000 / duration))
  const to = Math.min(rows.length, last + pad + 1)
  // Stay inside calc_bars_count even on a day/week/month chart. Older
  // portions of a wide viewport are scheduled as separate, overlapping runs.
  const lower = historyIndex(rows, rows[to-1].closeTime - (1_000_000 * 60000 - MOMENTUM_WARMUP))
  const from = Math.max(0, first - pad, Math.min(last, lower), to - 8192)
  return { rows: rows.slice(from, to), first, last, from, to, left, right, missing: 0,
    live: to === rows.length, more: from > first }
}

export function momentumInputs(load, rows, ticker, limit, direct, replayClock) {
  const missing = new Set()
  const prepare = async (klines, seed) => {
    const first = klines[0].openTime
    const from = seed ? Math.max(0, first - MOMENTUM_WARMUP) : first
    // Clip even cache hits. Seeking back within a forming hour does not
    // change that hour's nominal closeTime or necessarily change its OHLC.
    const cutoff = replayClock?.()
    const through = cutoff == null ? Infinity : Math.floor(cutoff / 60000) * 60000
    const to = Math.min(through, direct ? first : klines.at(-1).closeTime)
    const primary = direct ? rows() : []
    const end = Math.min(to, primary[0]?.time ?? to)
    const input = from < end ? await load(ticker, '1', {from, to: end, limit}) : []
    if (direct && from < to) {
      const start = historyIndex(primary, from), stop = historyIndex(primary, to)
      for (let i = start; i < stop; i++) input.push(primary[i])
    }
    const offset = attachMomentumMinutes(klines, input, seed, direct)
    if (seed) missing.clear()
    const now = cutoff ?? Date.now()
    for (let i=offset; i<klines.length; i++) {
      const bar = klines[i], last = bar[bucket].at(-1)
      const lagging = bar.openTime <= now && now < bar.closeTime && last?.closeTime < Math.floor(now / 60000) * 60000
      if (!last || lagging || bar.closed && last.closeTime !== Math.min(through,bar.closeTime)) missing.add(bar.openTime)
      else missing.delete(bar.openTime)
    }
  }
  return Object.assign(prepare, {missing})
}

export function momentumView(model, missing) {
  const from = model.anchorTime
  model.labels = model.labels.filter(label => label.x >= from)
  model.lines = model.lines.filter(line => line.x2 > from).map(line => line.x1 < from ? {...line, x1:from} : line)
  if (!missing.size) return
  // An entirely absent hour produces no iteration of the Pine loop. Do not
  // draw the previous close or report its position as a new observation.
  model.series = model.series.map(item => ({...item, points:item.points.map(point =>
    missing.has(point.time) ? {...point, value:null} : point)}))
  const last = model.series[0]?.points.at(-1)?.time
  if (!missing.has(last)) return
  model.tables = model.tables.map(table => table.cells[0]?.[0]
    ? {...table, cells:[[{...table.cells[0][0], text:'分钟数据缺失，等待补齐'}]]} : table)
  model.lines = model.lines.filter(line => line.x1 < last).map(line => ({...line,x2:Math.min(last,line.x2)}))
}

// Seed bars never reach the chart. Group only the off-chart minutes, leaving
// the original Pine loop to process every open, stop and confirmed close.
function seedBars(minutes, end) {
  const result = []
  for (let i = 0; i < end; i += 1440) {
    const group = minutes.slice(i, Math.min(i + 1440, end))
    const first = group[0], last = group.at(-1)
    let high = first.high, low = first.low
    for (const row of group) {
      high = Math.max(high, row.high)
      low = Math.min(low, row.low)
    }
    result.push({ time: first.time, openTime: first.time, closeTime: last.closeTime,
      open: first.open, high, low, close: last.close, closed: true, volume: 0, [bucket]: group })
  }
  return result
}

// The chart adapter supplies a private copy of the primary klines. Neither
// the chart's OHLC array nor a caller's script is changed here.
export function attachMomentumMinutes(klines, minutes, seed, direct) {
  let cursor = historyIndex(minutes, klines[0].openTime)
  const prefix = seed ? seedBars(minutes, cursor) : []
  for (const bar of klines) {
    if (direct) {
      // PineTS evaluates the array.get arm of a ternary even in direct mode.
      bar[bucket] = [{...bar}]
      continue
    }
    const first = cursor
    while (cursor < minutes.length && minutes[cursor].time < bar.closeTime) cursor++
    bar[bucket] = minutes.slice(first, cursor).filter(row => row.time >= bar.openTime)
  }
  klines.unshift(...prefix)
  return prefix.length
}

export function installMomentumMinutes(context) {
  if (!context.marketData[0]?.[bucket]) return
  const current = () => context.marketData[context.idx]
  const seconds = context.pine.timeframe.in_seconds.bind(context.pine.timeframe)
  context.pine.timeframe.in_seconds = value => {
    const bar = current()
    return value == null && bar?.[bucket]?.length > 1
      ? (bar.closeTime - bar.openTime) / 1000 : seconds(value)
  }
  context.pine.request.security_lower_tf = async () => {
    const rows = current()[bucket]
    if (!rows) throw Error('分钟行情未与图表时间对齐')
    return [fields.map(field => {
      const column = context.pine.array.new()
      for (const row of rows) column.array.push(row[field])
      return column
    })]
  }
}
