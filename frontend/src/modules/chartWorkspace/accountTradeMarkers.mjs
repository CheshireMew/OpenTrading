export function accountTradeSymbol(id) {
  const parts = String(id).split(':')
  if (parts[0]?.toLowerCase() !== 'binance' || parts.length > 3 || parts.length < 2) return null
  if (parts.length === 3 && !['spot', 'usdm'].includes(parts[1]?.toLowerCase())) return null
  const symbol = parts.at(-1).replaceAll('/', '').toUpperCase()
  return /^[A-Z0-9]+(?:USDT|USDC)$/.test(symbol) ? symbol : null
}

export function tradeAction(trade) {
  if (trade.market === 'spot') return trade.side === 'BUY' ? 'tradeBuy' : 'tradeSell'
  if (trade.positionSide === 'LONG') return trade.side === 'BUY' ? 'tradeOpenLong' : 'tradeCloseLong'
  if (trade.positionSide === 'SHORT') return trade.side === 'SELL' ? 'tradeOpenShort' : 'tradeCloseShort'
  return trade.side === 'BUY' ? 'tradeBuy' : 'tradeSell'
}

/** Match the candle containing the execution; never clamp an older fill to the first candle. */
export function projectAccountTrades(trades, bars, range) {
  if (!bars.length) return []
  const result = []
  for (const trade of trades) {
    if (range && (trade.time < range.from || trade.time > range.to)) continue
    let low = 0, high = bars.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (bars[middle].time <= trade.time) low = middle + 1
      else high = middle
    }
    const index = low - 1, bar = bars[index]
    if (!bar) continue
    const end = bar.closeTime ?? bars[index + 1]?.time ?? (index > 0 ? bar.time + bar.time - bars[index - 1].time : bar.time)
    if (trade.time >= end) continue
    result.push({ trade, chartTime: bar.time, barIndex: index, action: tradeAction(trade) })
  }
  return result
}

/** Keep labels outside nearby candle wicks and stack crowded executions away from price. */
export function layoutAccountTradeBadges(points) {
  const result = [], height = 18, gap = 18, separation = 5
  for (const point of points) {
    const left = point.x-point.width/2, right = left+point.width
    let top = point.side === 1 ? Math.max(point.candleBottom, point.priceY)+gap
      : Math.min(point.candleTop, point.priceY)-gap-height
    let overlap
    // Compare the same top boundary used below. Adding height/gap back to a
    // fractional top can round past box.top and repeatedly select the same box.
    while ((overlap = result.find(box => left < box.right+separation && right+separation > box.left && top < box.bottom+separation && top > box.top-height-separation))) {
      top = point.side === 1 ? overlap.bottom+separation : overlap.top-height-separation
    }
    result.push({ ...point, left, right, top, bottom: top+height, height })
  }
  return result
}
