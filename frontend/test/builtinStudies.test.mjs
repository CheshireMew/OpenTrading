import test from 'node:test'
import assert from 'node:assert/strict'
import { PineEngine } from '@luxalgo/vela-pinets'
import { BUILTIN_STUDIES, builtinStudy } from '../src/modules/chartWorkspace/builtinStudies.mjs'
import { installPineRuntimeCompat } from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
import { normalizeTechnicalSpec } from '../src/modules/chartWorkspace/technicalConditions.mjs'
import { runTechnicalComputation } from '../src/modules/chartWorkspace/technicalComputation.mjs'

installPineRuntimeCompat()
const start = Date.UTC(2025, 0, 1), step = 60000
const bars = Array.from({ length: 240 }, (_, i) => {
  const close = 100 + i * 0.04 + Math.sin(i / 5) * 8 + Math.cos(i / 13) * 3
  return { time: start + i * step, closeTime: start + (i + 1) * step,
    open: close - Math.sin(i) * 0.5, high: close + 1.5, low: close - 1, close, volume: 100 + (i * 37) % 110, closed: true }
})
const symbolInfo = { mintick: 0.01, ticker: 'TEST', tickerid: 'TEST', timezone: 'Etc/UTC', type: 'crypto', session: '24x7', currency: 'USDT', minmove: 1, pricescale: 100, pointvalue: 1 }
const engine = new PineEngine(), models = new Map()
async function evaluate(study, inputs = {}, data=bars) {
  const prepared = await engine.prepare(study.source, study.key)
  let session, timer
  try {
    const model = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Computation timed out: ' + study.key)), 8000)
      session = engine.execute({ prepared, bars:data, inputs, market: { symbol: 'TEST', timeframe: '1', symbolInfo }, mode: 'static' }, { onModel: resolve, onError: reject })
    })
    return { prepared, model }
  } finally { clearTimeout(timer); session?.stop() }
}
const last = (key, title) => models.get(key).series.find(item => !title || item.title === title).points.at(-1).value
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} != ${expected}`)
const wma = (values, n) => values.slice(-n).reduce((sum, value, index) => sum + value * (index + 1), 0) / (n * (n + 1) / 2)

test('all catalog studies compile, calculate every plot, expose editable inputs and support persistent alerts', async t => {
  assert.equal(new Set(BUILTIN_STUDIES.map(item => item.id)).size, 44)
  for (const study of BUILTIN_STUDIES) await t.test(study.key, async () => {
    const data=study.key==='pivot-points'?Array.from({length:3000},(_,index)=>({...bars[index%bars.length],time:bars[0].time+index*60000,closeTime:bars[0].time+(index+1)*60000})):bars
    const { prepared, model } = await evaluate(study,{},data)
    assert.ok(prepared.inputs.length, study.key + ' has no parameters')
    assert.ok(model.series.length, study.key + ' has no series')
    for (const series of model.series) {
      assert.ok(series.points.some(point => Number.isFinite(point.value)), study.key + ': empty plot ' + series.title)
      assert.ok(series.points.every(point => point.value == null || Number.isFinite(point.value) || Number.isNaN(point.value)), study.key + ': infinite value')
    }
    models.set(study.key, model)
    normalizeTechnicalSpec({ version: 1, kind: 'pine', timeframe: '1m', source: study.source })
  })
})

test('LazyBear VMA starts at price and matches the closed-form response on a rising series', async () => {
  const study = builtinStudy('builtin-study:opentrading:vma-lb')
  const data = bars.slice(0, 24).map((bar, i) => ({ ...bar, close: 100 + i }))
  const { prepared, model } = await evaluate(study, {}, data)
  assert.equal(prepared.meta.overlay, true)
  assert.equal(prepared.inputs.find(input => input.key === 'l').defval, 6)
  const series = model.series.find(item => item.title === 'VMA')
  assert.equal(series.points.length, data.length)
  for (const [i, point] of series.points.entries()) near(point.value, 100 + i - 5 * (1 - (5 / 6) ** i))
  assert.equal(series.style.width, 3)
  assert.ok(series.points.every(point => point.color === '#FF9800'))
  assert.deepEqual(model.barColors ?? [], [])
})

test('LazyBear VMA stays finite on flat prices, recovers when trading resumes, and supports a one-bar period', async () => {
  const study = builtinStudy('builtin-study:opentrading:vma-lb')
  const data = bars.map(bar => ({ ...bar, close: 123.5 }))
  const flat = await evaluate(study, {}, data)
  assert.ok(flat.model.series[0].points.every(point => point.value === 123.5))
  const resumed = [...data, ...bars.slice(0, 3).map((bar, i) => ({ ...bar,
    time: data.at(-1).time + (i + 1) * step, close: 129.5 + 6 * i }))]
  const recovered = await evaluate(study, {}, resumed)
  const points = recovered.model.series[0].points
  assert.ok(points.every(point => Number.isFinite(point.value)))
  near(points.at(-3).value, 124.5)
  assert.ok(points.at(-1).value > points.at(-3).value)
  const one = await evaluate(study, { l: 1, src: 'open' })
  for (const [i, point] of one.model.series[0].points.entries()) near(point.value, bars[i].open)
})

test('LazyBear VMA freezes and resumes across reversals; line and candle coloring are independent', async () => {
  const study = builtinStudy('builtin-study:opentrading:vma-lb')
  const closes = [100, 102, 104, 103, 101, 101, 101, 105, 106, 99, 98, 97]
  const data = bars.slice(0, closes.length).map((bar, i) => ({ ...bar, close: closes[i] }))
  // With a two-bar normalization window, gain alternates between 0 and 1/2.
  const expected = [100, 101, 102.5, 102.5, 102.5, 102.5, 101.75, 101.75, 103.875, 103.875, 100.9375, 98.96875]
  const colors = ['#2196F3', '#4CAF50', '#4CAF50', '#2196F3', '#2196F3', '#2196F3', '#F23645', '#2196F3', '#4CAF50', '#2196F3', '#F23645', '#F23645']
  const both = await evaluate(study, { l: 2, std: true, bc: true }, data)
  assert.deepEqual(both.model.series[0].points.map(point => point.value), expected)
  assert.deepEqual(both.model.series[0].points.map(point => point.color), colors)
  assert.deepEqual(both.model.barColors.map(point => point.color), colors)
  const candlesOnly = await evaluate(study, { l: 2, std: false, bc: true, lineColor: '#AABBCC' }, data)
  assert.deepEqual(candlesOnly.model.series[0].points.map(point => point.value), expected)
  assert.ok(candlesOnly.model.series[0].points.every(point => point.color === '#AABBCC'))
  assert.deepEqual(candlesOnly.model.barColors.map(point => point.color), colors)
  const lineOnly = await evaluate(study, { l: 2, std: true, bc: false }, data)
  assert.deepEqual(lineOnly.model.series[0].points.map(point => point.color), colors)
  assert.deepEqual(lineOnly.model.barColors ?? [], [])
})

test('moving averages, momentum, volume, channels and volatility match independent numeric references', () => {
  const closes = bars.map(bar => bar.close), tail = closes.slice(-20), mean = tail.reduce((a, b) => a + b, 0) / 20
  near(last('wma'), wma(closes, 20))
  near(last('roc'), 100 * (closes.at(-1) / closes.at(-15) - 1))
  near(last('momentum'), closes.at(-1) - closes.at(-11))
  let obv = 0, adl = 0, pvt = 0
  for (const [i, bar] of bars.entries()) {
    if (i) { obv += Math.sign(bar.close - bars[i - 1].close) * bar.volume; pvt += (bar.close / bars[i - 1].close - 1) * bar.volume }
    adl += (2 * bar.close - bar.low - bar.high) / (bar.high - bar.low) * bar.volume
  }
  near(last('obv', 'OBV'), obv); near(last('adl', 'ADL'), adl); near(last('pvt', 'PVT'), pvt)
  const tailBars = bars.slice(-20), flow = tailBars.reduce((sum, bar) => sum + (2 * bar.close - bar.low - bar.high) / (bar.high - bar.low) * bar.volume, 0)
  near(last('cmf'), flow / tailBars.reduce((sum, bar) => sum + bar.volume, 0))
  near(last('donchian', 'Upper'), Math.max(...tailBars.map(bar => bar.high)))
  near(last('donchian', 'Lower'), Math.min(...tailBars.map(bar => bar.low)))
  const deviation = Math.sqrt(tail.reduce((sum, value) => sum + (value - mean) ** 2, 0) / 20)
  near(last('bb-percent'), (closes.at(-1) - mean + 2 * deviation) / (4 * deviation))
  near(last('bbw', 'BBW'), 400 * deviation / mean)
  const aroonTail = bars.slice(-15), highest = Math.max(...aroonTail.map(bar => bar.high)), lowest = Math.min(...aroonTail.map(bar => bar.low))
  near(last('aroon', 'Aroon Up'), 100 * aroonTail.findLastIndex(bar => bar.high === highest) / 14)
  near(last('aroon', 'Aroon Down'), 100 * aroonTail.findLastIndex(bar => bar.low === lowest) / 14)
  const cciValues = tailBars.map(bar => (bar.high + bar.low + bar.close) / 3), cciMean = cciValues.reduce((a, b) => a + b, 0) / 20
  near(last('cci'), (cciValues.at(-1) - cciMean) / (0.015 * cciValues.reduce((sum, value) => sum + Math.abs(value - cciMean), 0) / 20))
  const returns = closes.slice(-20).map((close, i) => Math.log(close / closes[closes.length - 21 + i]))
  const avgReturn = returns.reduce((a, b) => a + b, 0) / 20
  near(last('historical-volatility', 'HV'), 100 * Math.sqrt(returns.reduce((sum, r) => sum + (r - avgReturn) ** 2, 0) / 20) * Math.sqrt(252))
})

test('edited inputs affect the actual result and WMA alerts fire on confirmed crossings after arming', async () => {
  const study = builtinStudy('builtin-study:opentrading:wma')
  const changed = await evaluate(study, { length: 7, source: 'open' })
  near(changed.model.series[0].points.at(-1).value, wma(bars.map(bar => bar.open), 7))
  assert.notEqual(changed.model.series[0].points.at(-1).value, last('wma'))
  const symbol = { id: 'binance:spot:TESTUSDT', symbol: 'TESTUSDT', exchange: 'binance', market: 'spot', currency: 'USDT', timeframes: ['1m'], timezone: 'Etc/UTC', metadata: { mintick: 0.01, pointvalue: 1 } }
  const after = bars[100].closeTime
  const spec = normalizeTechnicalSpec({ version: 1, kind: 'pine', timeframe: '1m', source: study.source, inputs: { length: 7 }, title: 'Crossed up' })
  const result = await runTechnicalComputation({ spec, symbol, bars, after }, { hash: async () => '' })
  const expected = bars.filter((bar, i) => i > 100 && bar.close > wma(bars.slice(0, i + 1).map(x => x.close), 7) && bars[i - 1].close <= wma(bars.slice(0, i).map(x => x.close), 7))
  assert.ok(expected.length > 1)
  assert.deepEqual(result.alerts.map(alert => alert.time), expected.map(bar => bar.closeTime))
})
