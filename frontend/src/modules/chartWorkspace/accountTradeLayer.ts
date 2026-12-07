import { registerRendererLayer } from '@luxalgo/vela/plugin'
import type { OHLCV } from '@luxalgo/vela'
import type { BinanceAccountTrade } from '@/modules/system/contracts'
import { layoutAccountTradeBadges, projectAccountTrades } from './accountTradeMarkers.mjs'
import { cw } from './locale'

export const ACCOUNT_TRADE_LAYER = 'opentrading-account-trades'
export interface AccountTradeLayerSource {
  trades: BinanceAccountTrade[]
  bars: () => readonly OHLCV[]
  background?: () => string
  hitAt?: (x: number, y: number) => BinanceAccountTrade | undefined
}

registerRendererLayer({
  id: ACCOUNT_TRADE_LAYER, placement: 'above-data',
  create: () => {
    let canvas: HTMLCanvasElement, context: CanvasRenderingContext2D | null
    return {
      mount(element) { canvas = element; context = element.getContext('2d'); canvas.dataset.accountTrades = 'true' },
      render({ data, coords, bounds, scale }) {
        if (!context) return
        const ctx = context, source = data as AccountTradeLayerSource | undefined
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height)
        canvas.dataset.markerCount = '0'
        if (!source) return
        source.hitAt = () => undefined
        if (!source.trades.length || !coords.barCount) return
        const bars = source.bars()
        const points: { trade: BinanceAccountTrade; text: string; x: number; priceX: number; priceY: number; side: 1 | -1; color: string; candleTop: number; candleBottom: number; width: number }[] = []
        ctx.save(); ctx.scale(coords.dpr, coords.dpr)
        ctx.beginPath(); ctx.rect(0, bounds.top, coords.width, bounds.height); ctx.clip()
        ctx.font = '500 10px Arial,"Microsoft YaHei",sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'
        for (const { trade, chartTime, barIndex, action } of projectAccountTrades(source.trades, bars, coords.visibleTimeRange())) {
          const x = coords.timeToX(chartTime), y = coords.priceToY(trade.price, scale, bounds)
          if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > coords.width || y < bounds.top || y > bounds.top + bounds.height) continue
          const side = trade.side === 'BUY' ? 1 : -1, color = side === 1 ? '#10b981' : '#f43f5e', text = cw(action)
          const width = Math.ceil(ctx.measureText(text).width)+24, spacing = Math.max(1, coords.pxPerBar())
          const radius = Math.ceil((width/2+spacing/2+6)/spacing)
          let candleTop = Infinity, candleBottom = -Infinity
          for (let index = Math.max(0, barIndex-radius); index <= Math.min(bars.length-1, barIndex+radius); index++) {
            if (Math.abs(coords.timeToX(bars[index]!.time)-x) > width/2+spacing/2+6) continue
            const high = coords.priceToY(bars[index]!.high, scale, bounds), low = coords.priceToY(bars[index]!.low, scale, bounds)
            candleTop = Math.min(candleTop, high, low); candleBottom = Math.max(candleBottom, high, low)
          }
          points.push({ trade, text, x: Math.max(width/2+3, Math.min(x, coords.width-width/2-3)), priceX: x, priceY: y, side, color, candleTop, candleBottom, width })
        }
        const boxes = layoutAccountTradeBadges(points)
        for (const box of boxes) {
          const { x, priceY, color, side, left, top, width, height, bottom } = box
          ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.globalAlpha = .28; ctx.setLineDash([2, 3])
          ctx.beginPath(); ctx.moveTo(box.priceX, side === 1 ? box.candleBottom+4 : box.candleTop-4); ctx.lineTo(x, side === 1 ? top-3 : bottom+3); ctx.stroke()
          ctx.setLineDash([]); ctx.globalAlpha = .7; ctx.fillStyle = color
          ctx.beginPath(); ctx.arc(box.priceX, priceY, 1.6, 0, Math.PI*2); ctx.fill()
          ctx.beginPath(); ctx.roundRect(left, top, width, height, 4)
          ctx.globalAlpha = .98; ctx.fillStyle = source.background?.() ?? '#0f0f0f'; ctx.fill()
          ctx.globalAlpha = .1; ctx.fillStyle = color; ctx.fill()
          ctx.globalAlpha = .5; ctx.strokeStyle = color; ctx.stroke()
          ctx.globalAlpha = 1; ctx.lineWidth = 1.3; ctx.lineCap = 'round'; ctx.lineJoin = 'round'
          const gx = left+8, gy = top+height/2
          ctx.beginPath(); ctx.moveTo(gx, gy+side*3); ctx.lineTo(gx, gy-side*3)
          ctx.moveTo(gx-2.5, gy-side*.5); ctx.lineTo(gx, gy-side*3); ctx.lineTo(gx+2.5, gy-side*.5); ctx.stroke()
          ctx.fillStyle = color; ctx.fillText(box.text, left+16, gy+.5)
        }
        ctx.restore()
        canvas.dataset.markerCount = String(points.length)
        source.hitAt = (clientX, clientY) => {
          const rect = canvas.getBoundingClientRect(), x = clientX-rect.left, y = clientY-rect.top
          if (x < 0 || x > coords.width || y < bounds.top || y > bounds.top+bounds.height) return undefined
          return boxes.find(box => x >= box.left-3 && x <= box.right+3 && y >= box.top-3 && y <= box.bottom+3)?.trade
            ?? points.find(point => Math.hypot(point.priceX-x, point.priceY-y) <= 6)?.trade
        }
      },
    }
  },
})
