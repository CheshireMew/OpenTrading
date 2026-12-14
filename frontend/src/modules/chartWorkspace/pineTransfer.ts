import type { ExecutionHandlers, ExecutionRequest } from '@luxalgo/vela/plugin'

type Bar = ExecutionRequest['bars'][number] & { closed?: boolean }
type Model = Parameters<ExecutionHandlers['onModel']>[0]
type Span = [destination: number, source: number, count: number]

// Messages on one Worker port are ordered. Reference only the immediately
// preceding large response, never an arbitrary range inferred from its dates.
// The feed replaces closed objects when correcting a candle. A replacement,
// a forming bar or a gap always travels in the new response as-is.
export class PineBarSender {
  private previous = new WeakMap<Bar, number>()
  pack(bars: Bar[]) {
    if (bars.length < 512 || bars.length > 32000) return { bars }
    const next = new WeakMap<Bar, number>(), spans: Span[] = [], fresh: Bar[] = []
    let span: Span | undefined
    for (const [i, bar] of bars.entries()) {
      const index = bar.closed ? this.previous.get(bar) : undefined
      if (index === undefined) { fresh.push(bar); span = undefined }
      else if (span && span[1] + span[2] === index) span[2]++
      else { span = [i, index, 1]; spans.push(span) }
      if (bar.closed) next.set(bar, i)
    }
    this.previous = next
    return { bars: fresh, spans }
  }
}

export class PineBarReceiver {
  private previous: Bar[] = []
  unpack(bars: Bar[], spans?: Span[]) {
    if (!spans) return bars
    const result: Bar[] = []
    let index = 0
    for (const [at, from, count] of spans) {
      while (result.length < at) result.push(bars[index++]!)
      for (let i = from; i < from + count; i++) result.push(this.previous[i]!)
    }
    while (index < bars.length) result.push(bars[index++]!)
    return this.previous = result
  }
}

// Pine re-emits the complete plot on every tick. Send just the changed
// suffix when all fields of the earlier points still match. Other drawings,
// tables and markers always travel in full, including removals.
function samePoint<T extends object>(left: T, right: T) {
  if (left === right) return true
  const keys = Object.keys(left) as (keyof T)[]
  return keys.length === Object.keys(right).length && keys.every(key =>
    Object.prototype.hasOwnProperty.call(right, key) && Object.is(left[key], right[key]))
}
export class PinePlotTransfer {
  private previous?: Model
  pack(model: Model) {
    const prefixes: number[] = []
    const series = model.series.map((item, i) => {
      const last = this.previous?.series[i]
      let n = 0
      if (last && last.id === item.id && 'points' in last && 'points' in item && item.points.length >= 256) {
        const end = Math.min(last.points.length, item.points.length)
        while (n < end && samePoint(last.points[n]!, item.points[n]!)) n++
      }
      prefixes.push(n)
      return n && 'points' in item ? { ...item, points: item.points.slice(n) } : item
    })
    this.previous = model
    return { model: { ...model, series }, prefixes }
  }
  unpack(model: Model, prefixes: number[]) {
    for (const [i, item] of model.series.entries()) {
      const n = prefixes[i]
      const last = this.previous?.series[i]
      if (n && last && 'points' in last && 'points' in item) item.points = last.points.slice(0, n).concat(item.points)
    }
    return this.previous = model
  }
}
