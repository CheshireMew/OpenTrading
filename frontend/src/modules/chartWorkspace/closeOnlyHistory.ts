import { createCanvasLayer, saveLayerContext } from './canvasLayer'
import { registerRendererLayer } from '@luxalgo/vela/plugin'
import type { ChartBar } from './api'
import { cw } from './locale'

// Candle backends skip bars with no range. Mark the actual historic closes
// without fabricating candle bodies or changing the chart's selected style.
registerRendererLayer({
  id: 'opentrading-close-only-history', placement: 'above-data',
  create: () => {
    const layer = createCanvasLayer()
    return {
      mount: layer.mount,
      render({ bars, coords, bounds, scale, theme, priceStyle }) {
        const ctx = layer.clear()
        if (!ctx) return
        if (['line', 'area', 'baseline'].includes(priceStyle)) return
        const range = coords.visibleLogicalRange()
        const first = Math.max(0, Math.floor(range.from)), last = Math.min(bars.length - 1, Math.ceil(range.to))
        let count = 0
        saveLayerContext(ctx, coords, bounds)
        ctx.fillStyle = theme.textColor; ctx.globalAlpha = .7
        for (let i = first; i <= last; i++) {
          const bar = bars[i] as ChartBar | undefined
          if (!bar?.closeOnly) continue
          const x = coords.logicalToX(i), y = coords.priceToY(bar.close, scale, bounds)
          ctx.beginPath(); ctx.arc(x, y, Math.min(2, Math.max(1, coords.pxPerBar() * .2)), 0, Math.PI * 2); ctx.fill()
          count++
        }
        if (count) {
          ctx.globalAlpha = 1; ctx.font = '12px Arial, "Microsoft YaHei", sans-serif'
          ctx.textAlign = 'right'
          ctx.fillText(cw('closeOnlyHistory'), coords.width - 12, bounds.top + bounds.height - 12)
        }
        ctx.restore()
      },
    }
  },
})
