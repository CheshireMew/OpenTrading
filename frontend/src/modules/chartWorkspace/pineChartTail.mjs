import { runPineOrderedTicks } from './pineTickRuntime.mjs'
import { historyIndex } from './indicatorHistory.mjs'

// Vela chooses "static" for any study subscribed to viewport changes. A
// windowed chart needs those notifications even when the Pine code itself
// ignores the viewport. Keep one PineTS context per such live window.
const windows = new WeakMap()
export function enableChartTail(prepared) {
  const window = {
    current: null, from: -Infinity, renderedFrom: -Infinity, redraw: false,
    input(rows) {
      const current = window.current
      if (!current) return rows
      if (window.redraw) return rows.slice(-1)
      const {pine, ctx} = current, last = pine.data.at(-1)
      if (!ctx._varSnapshot || last?.closed !== false) return rows
      const index = historyIndex(rows, last.openTime)
      // PineTS already owns the previous candles. updateTail needs the
      // replacement for the forming candle and every bar appended since it.
      return rows[index]?.time === last.openTime ? rows.slice(index) : rows
    },
  }
  windows.set(prepared, window)
  return window
}

// Keep the complete Pine state (including recursive series, varip and drawing
// indices). Only the time series passed to Vela's scene builder are windowed.
function projection(window, redraw = false) {
  const { pine, ctx } = window.current, root = ctx.fullContext ?? ctx
  window.renderedFrom = window.from
  const plots = { ...root.plots }
  for (const [key, plot] of Object.entries(plots)) {
    const points = plot.data
    if (!Array.isArray(points) || points.length < 2 || !(points[0].time < window.from)) continue
    plots[key] = { ...plot, data: points.slice(historyIndex(points, window.from)) }
  }
  const view = Object.create(ctx, {
    fullContext: { value: Object.create(root, { plots: { value: plots } }) },
    ...(redraw ? { alerts: { value: [] }, warnings: { value: [] } } : {}),
  })
  return { pine, ctx: view }
}

export async function runPineWindow(options, run) {
  const { cacheKey, source, klines } = options
  if (!windows.has(cacheKey)) return runPineOrderedTicks(options, run)
  const window = windows.get(cacheKey), current = window.current
  if (current && window.redraw) {
    window.redraw = false
    return projection(window, true)
  }
  // The chart session replaces the key on input changes, historical edits,
  // source corrections or a different window. Never share state across them.
  if (!current || !current.ctx._varSnapshot ||
      current.pine.data.at(-1)?.closed !== false ||
      current.pine.data.at(-1)?.openTime !== klines[0]?.openTime) {
    if (window.minutes) await window.minutes(klines, true)
    const result = await run()
    window.current = { ...result, source }
    return projection(window)
  }
  const { pine, ctx } = current
  if (window.minutes) await window.minutes(klines, false)
  // Secondary calls retain the original provider, including its closures.
  // Refresh it even for a secondary-only event with unchanged hourly OHLC.
  Object.assign(current.source, source)
  if (Array.isArray(ctx.alerts)) ctx.alerts.length = 0
  if (Array.isArray(ctx.warnings)) ctx.warnings.length = 0
  // updateTail rolls back to the forming primary candle. Literal lower-timeframe
  // tuples only need the minutes in that candle and any candles appended since.
  window.refreshFrom = klines[0].openTime
  try { await pine.updateTail(ctx) }
  finally { window.refreshFrom = undefined }
  return projection(window)
}
