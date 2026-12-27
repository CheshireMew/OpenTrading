import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { accountTradeSymbol, layoutAccountTradeBadges, projectAccountTrades, tradeAction } from '../src/modules/chartWorkspace/accountTradeMarkers.mjs'

test('account executions match corresponding Binance pairs and preserve market identity', () => {
  assert.equal(accountTradeSymbol('binance:spot:BTCUSDT'), 'BTCUSDT')
  assert.equal(accountTradeSymbol('binance:usdm:BTCUSDC'), 'BTCUSDC')
  assert.equal(accountTradeSymbol('binance:BTC/USDT'), 'BTCUSDT')
  assert.equal(accountTradeSymbol('binance:usdm:龙虾USDT'), '龙虾USDT')
  assert.equal(accountTradeSymbol('binance:spot:龙虾/usdc'), '龙虾USDC')
  for (const symbol of ['okx:BTCUSDT', 'binance:alpha:BTCUSDT', 'yahoo:stock:USDT', 'binance:spot:BTCBTC',
    'binance:usdm:龙/虾USDT', 'binance:usdm:龙虾//USDT', 'binance:usdm:龙虾BTC', 'binance:usdm:' + '龙'.repeat(25) + 'USDT']) {
    assert.equal(accountTradeSymbol(symbol), null)
  }
  assert.equal(tradeAction({ market: 'usdm', positionSide: 'LONG', side: 'SELL' }), 'tradeCloseLong')
  assert.equal(tradeAction({ market: 'usdm', positionSide: 'SHORT', side: 'BUY' }), 'tradeCloseShort')
  assert.equal(tradeAction({ market: 'spot', side: 'BUY' }), 'tradeBuy')
})

test('execution labels clear candle wicks and separate crowded trades without changing fill coordinates', () => {
  const points = [
    { x: 100, width: 44, side: 1, priceY: 120, candleTop: 80, candleBottom: 160 },
    { x: 114, width: 44, side: 1, priceY: 130, candleTop: 80, candleBottom: 160 },
    { x: 114, width: 44, side: -1, priceY: 100, candleTop: 80, candleBottom: 160 },
    { x: 128, width: 44, side: -1, priceY: 102, candleTop: 80, candleBottom: 160 },
  ]
  const boxes = layoutAccountTradeBadges(points)
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i]
    assert.equal(box.priceY, points[i].priceY)
    assert.ok(box.side === 1 ? box.top >= box.candleBottom + 18 : box.bottom <= box.candleTop - 18)
    for (const previous of boxes.slice(0, i)) {
      assert.ok(box.right <= previous.left || box.left >= previous.right || box.bottom <= previous.top || box.top >= previous.bottom)
    }
  }
})

test('crowded sell labels with fractional chart coordinates finish without freezing the chart', () => {
  const y = 555 / 137
  const points = Array.from({ length: 12 }, (_, index) => ({
    x: 100 + index % 3, width: 44, side: index % 4 === 3 ? 1 : -1,
    priceY: y, candleTop: y, candleBottom: y + 40,
  }))
  // Bound the real layout call so a recurrence fails instead of hanging the runner.
  const boxes = runInNewContext('layout(points)', { layout: layoutAccountTradeBadges, points }, { timeout: 1000 })
  assert.equal(boxes.length, points.length)
  for (const [index, box] of boxes.entries()) {
    assert.equal(box.priceY, points[index].priceY)
    assert.ok(box.side === 1 ? box.top >= box.candleBottom + 18 : box.bottom <= box.candleTop - 18)
    for (const previous of boxes.slice(0, index)) {
      assert.ok(box.right <= previous.left || box.left >= previous.right || box.bottom <= previous.top || box.top >= previous.bottom)
    }
  }
})

test('fills attach to the containing candle without moving old or missing-period executions', () => {
  const bars = [{ time: 300000, closeTime: 600000 }, { time: 600000, closeTime: 900000 }, { time: 1200000, closeTime: 1500000 }]
  const fills = [299999, 300001, 599999, 600000, 1000000, 1400000, 1500000].map(time => ({ time, price: 105, side: 'BUY', market: 'spot' }))
  const result = projectAccountTrades(fills, bars)
  assert.deepEqual(result.map(row => row.chartTime), [300000, 300000, 600000, 1200000])
  assert.equal(result[0].trade.time, 300001)
  assert.equal(result[0].trade.price, 105)
  assert.equal(projectAccountTrades(fills, bars, { from: 600000, to: 900000 }).length, 1)
})
