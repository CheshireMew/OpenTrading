import { registerRendererLayer } from '@luxalgo/vela/plugin'
import type { OHLCV } from '@luxalgo/vela'

export const PATTERN_RANGE_LAYER = 'opentrading-pattern-range'
export interface PatternRangeSource {
  start?: number
  end?: number
  bars: readonly OHLCV[]
  pointAt?: (x: number, y: number) => number | undefined
}

registerRendererLayer({
  id: PATTERN_RANGE_LAYER, placement: 'above-data',
  create: () => {
    let canvas: HTMLCanvasElement, context: CanvasRenderingContext2D | null
    return {
      mount(element) { canvas = element; context = canvas.getContext('2d') },
      render({ data, bars, coords, bounds }) {
        if (!context) return
        context.setTransform(1, 0, 0, 1, 0, 0)
        context.clearRect(0, 0, canvas.width, canvas.height)
        const source = data as PatternRangeSource | undefined
        if (!source) return
        source.bars = bars
        source.pointAt = (clientX, clientY) => {
          const rect = canvas.getBoundingClientRect(), x = clientX - rect.left, y = clientY - rect.top
          if (x < 0 || x > coords.width || y < bounds.top || y > bounds.top + bounds.height) return
          return bars[Math.max(0, Math.min(bars.length - 1, Math.round(coords.xToLogical(x))))]?.time
        }
        if (source.start === undefined || source.end === undefined) return
        const left = coords.timeToX(source.start) - coords.bodySpacing() / 2
        const right = coords.timeToX(source.end) - coords.bodySpacing() / 2
        context.save(); context.scale(coords.dpr, coords.dpr)
        context.beginPath(); context.rect(0, bounds.top, coords.width, bounds.height); context.clip()
        context.fillStyle = '#16b6e51c'; context.fillRect(left, bounds.top, right - left, bounds.height)
        context.strokeStyle = '#16b6e5'; context.lineWidth = 1; context.setLineDash([5, 4])
        context.beginPath(); context.moveTo(left, bounds.top); context.lineTo(left, bounds.top + bounds.height)
        context.moveTo(right, bounds.top); context.lineTo(right, bounds.top + bounds.height); context.stroke()
        context.restore()
      },
    }
  },
})
