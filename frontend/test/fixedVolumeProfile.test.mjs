import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import * as intervals from '../src/modules/chartWorkspace/intervals.mjs'
import * as tradeProfiles from '../src/modules/chartWorkspace/tradeVolumeProfile.mjs'

const MINUTE = 60_000
const bar = (time, volume = 10) => ({ time, open: 100, high: 101, low: 99, close: 100.5, volume, closeTime: time + 5 * MINUTE, closed: true })
const code = ts.transpileModule(readFileSync(new URL('../src/modules/chartWorkspace/fixedVolumeProfile.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
async function wait(check) {
  const end = Date.now() + 2500
  while (!check()) { if (Date.now() > end) throw new Error('Fixed profile did not settle'); await new Promise(resolve => setTimeout(resolve, 10)) }
}
function fixture(options = {}) {
  const requests = [], listeners = new Map(), errors = [], exports = {}
  const runtime = { paused: false, actions: new Set(), replayTime: () => clock, onError: error => errors.push(error) }
  let clock = options.clock ?? 47 * MINUTE, reader, subscription
  const provider = { resolve: async () => ({ id: 'binance:spot:BTCUSDT', timeframes: options.unsupported ? ['1h'] : ['5m'] }),
    subscribe: (_symbol, _timeframe, callback) => { subscription = callback; return () => { subscription = undefined } } }
  const load = async (query, signal) => {
    requests.push({ ...query, signal })
    if (options.load) return options.load(query, signal)
    return { bars: Array.from({ length: 24 }, (_, i) => bar(i * 5 * MINUTE)).filter(row => row.time >= query.start && row.time < query.end) }
  }
  const modules = {
    './api': { chartApi: { bars: load, replayBars: load } },
    './marketIdentity': { fromVela: id => id.replace(/^(?:opentrading|replay\d*):/, ''), timeframes: { '60': '1h' } },
    './replayModel': { periodDuration: () => 5 * MINUTE, periodEnd: (time, tf) => time + (tf === '1h' ? 60 : 5) * MINUTE },
    './volumeProfile': { volumeProfileRuntime: () => runtime, volumeProfileTimeframe: () => '5m', profileBarEnd: row => row.closeTime },
    './drawingExtensions': { FIXED_PROFILE_DATA: 'opentrading.fixed-profiles' },
    './intervals.mjs':intervals,
    './tradeVolumeProfile.mjs':tradeProfiles,
  }
  new Function('require', 'exports', code)(name => modules[name], exports)
  const chart = { market: { symbol: options.live ? 'opentrading:binance:spot:BTCUSDT' : 'replay1:binance:spot:BTCUSDT', timeframe: '60', offline: false },
    data: { providerInstance: () => provider }, drawings: { all: () => [{ id: 'a', type: 'fixedrangevp', visible: true }] },
    on: (name, callback) => { listeners.set(name, callback); return () => listeners.delete(name) } }
  const dispose = exports.installFixedVolumeProfiles(chart, (_key, data) => { reader = data })
  const read = (from = 0, to = 0, main = []) => reader.read('a', from, to, main)
  return { read, state: () => reader.state('a'), requests, runtime, errors, dispose, listeners, chart, tick: row => subscription?.(row), clock: value => { clock = value } }
}

test('fixed profile replay excludes unclosed fine candles and fetches only the newly elapsed interval', async () => {
  const ctx = fixture()
  try {
    assert.deepEqual(ctx.read(), [])
    await wait(() => ctx.read().length === 9)
    assert.equal(ctx.read().reduce((sum, row) => sum + row.volume, 0), 90)
    assert.equal(ctx.requests[0].end, 45 * MINUTE)
    ctx.clock(60 * MINUTE); ctx.read()
    await wait(() => ctx.read().length === 12)
    assert.equal(ctx.requests.length, 2)
    assert.equal(ctx.requests[1].start, 45 * MINUTE)
    ctx.clock(20 * MINUTE)
    assert.equal(ctx.read().length, 4)
    ctx.clock(60 * MINUTE)
    assert.equal(ctx.read().length, 12)
  } finally { ctx.dispose() }
})

test('rewinding during a request aborts it and does not mark future samples as already loaded', async () => {
  const pending = []
  const ctx = fixture({ clock: 60 * MINUTE, load: (query, signal) => new Promise(resolve => pending.push({ query, signal, resolve })) })
  try {
    ctx.read(); await wait(() => pending.length === 1)
    ctx.clock(20 * MINUTE); ctx.read()
    assert.equal(pending[0].signal.aborted, true)
    pending[0].resolve({ bars: Array.from({ length: 12 }, (_, i) => bar(i * 5 * MINUTE)) })
    await wait(() => pending.length === 2)
    pending[1].resolve({ bars: Array.from({ length: 4 }, (_, i) => bar(i * 5 * MINUTE)) })
    await wait(() => ctx.read().length === 4)
    ctx.clock(60 * MINUTE); ctx.read(); await wait(() => pending.length === 3)
    assert.equal(pending[2].query.start, 20 * MINUTE)
    pending[2].resolve({ bars: Array.from({ length: 8 }, (_, i) => bar((i + 4) * 5 * MINUTE)) })
    await wait(() => ctx.read().length === 12)
  } finally { ctx.dispose() }
})

test('live cumulative volume replaces the same sample, survives a late history page, and pauses cleanly', async () => {
  let pending
  const ctx = fixture({ live: true, load: async query => {
    if (!pending) return { bars: [bar(0)] }
    return new Promise(resolve => { pending = resolve })
  } })
  try {
    ctx.read(); await wait(() => ctx.read().length === 1)
    ctx.tick(bar(0, 45)); ctx.tick(bar(0, 55))
    assert.equal(ctx.read()[0].volume, 55)
    pending = true; ctx.read(0, 60 * MINUTE)
    await wait(() => typeof pending === 'function')
    ctx.tick(bar(60 * MINUTE, 80))
    pending({ bars: [bar(60 * MINUTE, 10)] })
    await wait(() => ctx.read(0, 60 * MINUTE).length === 2)
    assert.equal(ctx.read(0, 60 * MINUTE).at(-1).volume, 80)
    ctx.runtime.paused = true; for (const action of ctx.runtime.actions) action()
    assert.deepEqual(ctx.read(), [])
    const count = ctx.requests.length; await new Promise(resolve => setTimeout(resolve, 160))
    assert.equal(ctx.requests.length, count)
  } finally { ctx.dispose() }
})

test('unavailable fine history falls back to chart bars and preserves the replay cutoff', async () => {
  const ctx = fixture({ unsupported: true })
  try {
    assert.equal(ctx.state(),'loading')
    ctx.read(); await new Promise(resolve => setTimeout(resolve, 180))
    assert.equal(ctx.requests.length, 0)
    assert.equal(ctx.state(),'empty')
    const bars=[bar(0,80),bar(60*MINUTE,90)]
    assert.deepEqual(ctx.read(0,0,bars),[bars[0]])
  } finally { ctx.dispose() }
})
