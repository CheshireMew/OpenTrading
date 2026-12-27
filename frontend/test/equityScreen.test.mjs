import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultSelection, matches, screenRow, sortRows, validSelection } from '../src/modules/market/equityScreen.ts'
import { evaluateScreenScript, prepareScreenScript } from '../src/modules/market/equityPine.mjs'

const product = {
  ticker: 'XYZ', company: { asset_type: 'stock' }, chart_id: 'binance:spot:XYZBUSDT',
  symbol: 'XYZBUSDT', source_id: 'binance_bstocks', shares_per_token: 1,
}
const quote = { status: 'ok', price: 120, rvol: 2, atr_pct: 0.5, sma20: 110, sma60: 105, sma120: 100 }
const report = { status: 'ok', earnings_per_share: 4, book_per_share: 10, roe: 15, liabilities_pct: 40 }

test('separate products use the correct number of underlying shares and never coerce missing data to zero', () => {
  const spot = screenRow(product, quote, report)
  const chain = screenRow({ ...product, shares_per_token: 1.2 }, quote, report)
  const missing = screenRow({ ...product, shares_per_token: null }, quote, report)
  const loss = screenRow(product, quote, { ...report, earnings_per_share: -3, book_per_share: 0 })
  const etf = screenRow({ ...product, company: { asset_type: 'etf' } }, quote, report)
  assert.equal(spot.values.pe, 30)
  assert.equal(chain.values.pe, 25)
  assert.equal(chain.values.pb, 10)
  assert.equal(missing.values.pb, undefined)
  assert.equal(loss.values.pe, undefined)
  assert.equal(loss.values.pb, undefined)
  assert.equal(etf.values.roe, undefined)
  const rules = [{ metric: 'pe', operator: '<=', value: 25 }, { metric: 'vs20', operator: '>', value: 0 }]
  const selection = { ...defaultSelection(), rules, trend: 'bull' }
  assert.equal(validSelection(selection), true)
  assert.equal(validSelection({ ...selection, rules: [{ ...rules[0], value: null }] }), false)
  assert.equal(matches(chain, selection), true)
  assert.equal(matches(spot, selection), false)
  assert.equal(matches(missing, selection), false)
  assert.equal(matches(loss, selection), false)
  assert.equal(matches(missing, selection, true), true)
  assert.deepEqual(sortRows([missing, spot, chain], 'pe', true), [chain, spot, missing])
  assert.deepEqual(sortRows([missing, spot, chain], 'pe', false), [spot, chain, missing])
})

const step = 900000
const snapshot = {
  symbol: { id: product.chart_id, symbol: product.symbol, exchange: 'binance', market: 'spot', currency: 'USDT',
    timeframes: ['15m'], timezone: 'Etc/UTC', metadata: { mintick: 0.01, pointvalue: 1 } },
  timeframe: '15m', step,
  rows: Array.from({ length: 60 }, (_, i) => [Date.UTC(2026, 0, 1) + i * step, 99 + i, 100 + i, 98 + i, 99 + i, i === 59 ? 150 : 20]),
}
async function evaluate(source, version = 6) {
  const script = { source: '//@version=' + version + '\n' + source, libraries: {}, settings: {} }
  await prepareScreenScript(script)
  return evaluateScreenScript(script, snapshot)
}

test('the frozen Pine screen reports final numeric plots, na and only the final alert', async () => {
  const outputs = await evaluate(`indicator("Volume")
plot(volume / ta.sma(volume, 10)[1], "RVOL")
plot(ta.atr(14), "ATR")
plot(barstate.islast ? na : close, "Missing")
alertcondition(bar_index == 58, "Old", "Before")
alertcondition(bar_index == 59, "Now", "Final")`)
  assert.deepEqual(outputs, { 'plot:RVOL': 7.5, 'plot:ATR': 2, 'plot:Missing': null, alert: 1, 'alert:Now': 1 })
  assert.deepEqual(await evaluate('indicator("Previous")\nalertcondition(bar_index == 58, "Past", "Past")', 5), { alert: 0 })
  await assert.rejects(evaluate('indicator("Other")\nplot(request.security("BINANCE:BTCUSDT","1D",close))'))
})

test('strategy order placement and simulated fills are distinct', async () => {
  const script = i => `strategy("Test")
if bar_index == ${i}
    strategy.entry("Long", strategy.long)`
  assert.deepEqual(await evaluate(script(58)), { position: 1, buy: 1, sell: 0 })
  assert.deepEqual(await evaluate(script(59)), { position: 0, buy: 0, sell: 0 })
})
