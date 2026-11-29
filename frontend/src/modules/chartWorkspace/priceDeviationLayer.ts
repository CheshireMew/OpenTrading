import { registerRendererLayer } from '@luxalgo/vela/plugin'

// Use the price pane's projection and latest bar, even when the cursor is over
// an older candle or the empty space to its right. Cursor-tier repaints also
// keep the label aligned while zooming, scaling or receiving live prices.
registerRendererLayer({
  id: 'opentrading-price-deviation',
  repaintOnCursor: true,
  create: () => {
    let label: HTMLSpanElement
    return {
      mount(canvas) {
        label = document.createElement('span')
        label.className = 'cw-price-deviation'
        Object.assign(label.style, {
          position: 'absolute', display: 'none', pointerEvents: 'none', zIndex: '1',
          transform: 'translate(-100%, -50%)', boxSizing: 'border-box',
          height: '20px', padding: '0 5px', border: '1px solid', borderRadius: '2px',
          fontSize: '12px', lineHeight: '18px', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
        })
        canvas.parentElement?.append(label)
      },
      render({ bars, cursor, coords, bounds, scale, theme }) {
        const latest = bars[bars.length - 1]?.close
        if (!cursor || typeof latest !== 'number' || !Number.isFinite(latest) || latest <= 0 || bounds.height < 20 ||
          cursor.x < 0 || cursor.x > coords.width ||
          cursor.y < bounds.top || cursor.y > bounds.top + bounds.height) {
          label.style.display = 'none'
          return
        }
        const price = coords.yToPrice(cursor.y, scale, bounds)
        const change = (price - latest) / latest * 100
        if (!Number.isFinite(change)) { label.style.display = 'none'; return }
        // Round before adding the sign so a level at the current price never
        // flashes a misleading -0.00% due to coordinate conversion precision.
        const rounded = Number(change.toFixed(2))
        label.textContent = `${rounded > 0 ? '+' : rounded < 0 ? '−' : ''}${Math.abs(rounded).toFixed(2)}%`
        Object.assign(label.style, {
          display: 'block', left: `${Math.max(0, coords.width - 6)}px`,
          top: `${Math.max(bounds.top + 10, Math.min(bounds.top + bounds.height - 10, cursor.y))}px`,
          background: theme.background, borderColor: theme.borderColor, fontFamily: theme.fontFamily,
          color: rounded > 0 ? theme.upColor : rounded < 0 ? theme.downColor : theme.textColor,
        })
      },
      destroy() { label?.remove() },
    }
  },
})
