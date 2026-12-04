import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import * as vue from 'vue'

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const rule = () => ({ id: 'A', version: 1, symbol: 'BTC/USDT', name: 'BTC price', metric: 'price', operator: 'crosses', threshold: 100,
  enabled: true, cooldownMinutes: 1, notificationChannels: ['in_app'], configuration: { chartSymbolId: 'binance:spot:BTCUSDT', initialPrice: 90, once: true } })
const replayMatcher = {}
new Function('exports', ts.transpileModule(fs.readFileSync(new URL('../src/modules/chartWorkspace/replayPriceAlerts.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(replayMatcher)
function setup(api = {}, options = {}) {
  global.window = new EventTarget()
  const host = new EventTarget(), writes = [], delivered = [], values = [rule()], actions = []
  const storage = options.storage ?? new Map()
  let quoteCalls = 0
  Object.assign(host, { contains: () => true, getBoundingClientRect: () => ({ top: 0 }), tagName: 'DIV' })
  const renderer = { latestPrice: 95, priceAlerts: { host, hitAt: () => 'A' }, priceAtClient: (_x, y) => 200 - y,
    setPriceAlerts(lines) { this.priceAlerts.alerts = lines; this.priceAlerts.geometry?.({ left: 0, right: 500, top: 0, bottom: 200, lines: lines.map(line => ({ ...line, y: 200 - line.price })) }) } }
  const researchApi = {
    getWorkbench: async () => ({ alerts: values }),
    createAlert: async body => { writes.push({ create: body }); return { ...rule(), ...body, id: 'created', version: 1 } },
    deleteAlert: async (id, version) => { writes.push({ delete: id, version }); return { deleted: true } },
    updateAlert: async (id, body) => { writes.push({ id, ...body }); return { ...rule(), ...body, id, version: 2 } }, ...api,
  }
  const modules = {
    vue, '@luxalgo/vela/plugin': { registerWidgetAction: action => { actions.push(action); return () => {} } },
    '@/utils/storage': { getLocalStorage: () => ({ getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }) },
    '@/modules/research/api': { researchApi }, '@/modules/research/alertDelivery': { prepareAlertAudio: async () => true, enableAlertDelivery: options.enableDelivery ?? (async () => {}), deliverAlertEvent: async event => { delivered.push(event) } },
    './chartPresentation': { WorkspaceRenderer: { forHost: () => renderer } }, './api': { chartApi: { quotes: async () => { quoteCalls++; return options.quotes ?? [{ price: 95, updated_at: Date.now() }] } } },
    './replayPriceAlerts': replayMatcher,
    './technicalAlertRules': { armTechnicalSpec: async () => { throw Error('Unexpected technical computation in a price-alert test') } },
    './provider': { fromVela: () => 'binance:spot:BTCUSDT' }, './locale': { cw: key => key, formatNumber: String, workspaceMarketLabel: id => id },
  }
  const cache = new Map()
  function load(name) {
    if (cache.has(name)) return cache.get(name)
    const exports = {}; cache.set(name, exports)
    const code = ts.transpileModule(fs.readFileSync(new URL('../src/modules/chartWorkspace/' + name + '.ts', import.meta.url), 'utf8'),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    new Function('require', 'exports', code)(id => modules[id] ?? (id.startsWith('./') ? load(id.slice(2)) : (() => { throw Error(id) })()), exports)
    return exports
  }
  const exports = load('workspaceAlerts')
  const workspace = vue.shallowRef(), symbols = vue.ref([{ id: 'binance:spot:BTCUSDT', name: 'BTC/USDT', market: 'spot', metadata: { mintick: .01 } }])
  const callbacks = new Set(), start = Date.UTC(2026, 10, 20)
  const replay = options.replay ? { active: vue.ref(true), sessionId: vue.ref('session-1'), cellId: vue.ref('cell'),
    symbol: vue.ref({ id: 'binance:spot:BTCUSDT' }), now: vue.ref(start), account: { price: 90 },
    subscribeSourceBars(callback) { callbacks.add(callback); return () => callbacks.delete(callback) } } : undefined
  const controller = exports.createWorkspaceAlerts({ workspace, symbols, replay })
  if (options.paused) controller.pause()
  const cell = { id: 'cell', host, symbol: 'BTC' }
  workspace.value = { active: cell, cells: () => [cell], context: () => ({ host }), on: () => () => {}, setActiveCell() {} }
  function pointer(target, type, y) {
    const event = new Event(type, { cancelable: true })
    Object.assign(event, { button: 0, isPrimary: true, pointerId: 1, clientX: 150, clientY: y })
    target.dispatchEvent(event)
  }
  function minute(index, prices = {}) {
    const bar = { time: start + index * 60000, closeTime: start + (index + 1) * 60000, open: 90, high: 110, low: 89, close: 90, closed: true, ...prices }
    replay.now.value = bar.closeTime; replay.account.price = bar.close
    for (const cb of callbacks) cb({ sessionId: replay.sessionId.value, symbolId: 'binance:spot:BTCUSDT', bar })
  }
  return { controller, renderer, host, writes, pointer, delivered, replay, minute, storage, actions, quoteCalls: () => quoteCalls }
}

test('a closed-session quote permits setting an alert without inventing a current crossing baseline', async () => {
  const {controller,writes}=setup({}, {quotes:[{price:95,updated_at:Date.now()-86400000}]})
  try {
    await flush()
    await controller.add({symbolId:'binance:spot:BTCUSDT',price:100})
    assert.equal(writes[0].create.threshold,100)
    assert.equal(writes[0].create.configuration.initialPrice,undefined)
    assert.equal(controller.open.value,false)
  } finally {controller.dispose()}
})

test('a paused workspace does not restart alert polling when its chart finishes initializing', async t => {
  let reads = 0, timers = 0
  t.mock.method(globalThis, 'setInterval', () => { timers++; return 1 })
  const { controller } = setup({ getWorkbench: async () => { reads++; return { alerts: [] } } }, { paused: true })
  try {
    await flush()
    assert.equal(reads, 0)
    assert.equal(timers, 0)
    controller.resume()
    await flush()
    assert.equal(reads, 1)
    assert.equal(timers, 1)
  } finally { controller.dispose() }
})

test('dragging previews the price, Escape cancels, and releasing saves only the final price', async () => {
  const { controller: c, renderer, host, writes, pointer } = setup()
  try {
    await flush()
    pointer(host, 'pointerdown', 100); pointer(window, 'pointermove', 120)
    assert.equal(renderer.priceAlerts.alerts[0].price, 80)
    assert.deepEqual(writes, [])
    const escape = new Event('keydown', { cancelable: true }); Object.assign(escape, { key: 'Escape' }); window.dispatchEvent(escape)
    assert.equal(renderer.priceAlerts.alerts[0].price, 100)
    pointer(host, 'pointerdown', 100); pointer(window, 'pointermove', 110); pointer(window, 'pointerup', 110)
    await flush()
    assert.equal(writes.length, 1)
    assert.equal(writes[0].threshold, 90)
    assert.equal(writes[0].configuration.initialPrice, 95)
    assert.equal(c.alerts.value[0].threshold, 90)
  } finally { c.dispose() }
})

test('clicking the line opens its editor; direct deletion removes both the rule and line', async () => {
  const { controller: c, renderer, host, writes, pointer } = setup()
  try {
    await flush()
    pointer(host, 'pointerdown', 100); pointer(window, 'pointerup', 100)
    assert.equal(c.open.value, true)
    assert.equal(c.form.id, 'A')
    c.open.value = false
    await c.remove(c.alerts.value[0])
    assert.deepEqual(writes, [{ delete: 'A', version: 1 }])
    assert.deepEqual(renderer.priceAlerts.alerts, [])
    assert.deepEqual(c.alerts.value, [])
  } finally { c.dispose() }
})

test('a failed move restores the original price and reports the error', async () => {
  const { controller: c, renderer, host, pointer } = setup({ updateAlert: async () => { throw new Error('Save failed') } })
  try {
    await flush()
    pointer(host, 'pointerdown', 100); pointer(window, 'pointermove', 120); pointer(window, 'pointerup', 120)
    await flush()
    assert.equal(c.error.value, 'Save failed')
    assert.equal(renderer.priceAlerts.alerts[0].price, 100)
  } finally { c.dispose() }
})

test('a one-shot trigger removes its chart line immediately, without enabling it for reuse', async () => {
  let triggered = false
  const active = setup({ getWorkbench: async () => ({ alerts: triggered ? [] : [rule()] }) })
  try {
    await flush()
    triggered = true
    window.dispatchEvent(new CustomEvent('opentrading:alert-triggered', { detail: { entityId: 'A' } }))
    assert.deepEqual(active.renderer.priceAlerts.alerts, [])
    await flush()
    assert.deepEqual(active.renderer.priceAlerts.alerts, [])
  } finally { active.controller.dispose() }
})

test('quick creation stays on the chart and does not request notification permission', async () => {
  const delivery = []
  const test = setup({}, { enableDelivery: (...args) => { delivery.push(args); return new Promise(() => {}) } }), c = test.controller
  try {
    await flush()
    const pending = c.add({ symbolId: 'binance:spot:BTCUSDT', price: 100.004 })
    assert.equal(c.open.value, false)
    assert.equal(c.editing.value, false)
    await pending
    assert.equal(c.open.value, false)
    assert.equal(c.editing.value, false)
    assert.equal(test.writes[0].create.configuration.initialPrice, 95)
    assert.equal(test.writes[0].create.threshold, 100)
    assert.deepEqual(delivery, [[true, true, { requestPermission: false }]])
  } finally { c.dispose() }
})

test('saved defaults survive reopening and apply to new alerts without changing existing rules', async () => {
  const first = setup(), c = first.controller
  let storage
  try {
    await flush(); c.showSettings()
    Object.assign(c.settingsForm, { operator: 'crosses_below', once: false, sound: false, windows: false })
    c.saveSettings(); c.open.value = false
    await c.add()
    assert.equal(c.open.value, false)
    assert.equal(first.writes[0].create.threshold, 95)
    assert.equal(first.writes[0].create.operator, 'crosses_below')
    assert.deepEqual(first.writes[0].create.notificationChannels, ['in_app'])
    assert.equal(first.writes[0].create.configuration.once, false)
    assert.equal(c.alerts.value.find(alert => alert.id === 'A').operator, 'crosses')
    storage = first.storage
  } finally { c.dispose() }
  const reopened = setup({}, { storage, replay: true }), next = reopened.controller
  try {
    await flush(); next.showSettings()
    assert.deepEqual({ ...next.settingsForm }, { operator: 'crosses_below', once: false, sound: false, windows: false })
    next.settingsForm.once = true; next.settingsOpen.value = false; next.open.value = false
    await next.add({ symbolId: 'binance:spot:BTCUSDT', price: 100 })
    assert.equal(next.open.value, false)
    assert.equal(next.alerts.value[0].configuration.once, false)
    assert.equal(next.alerts.value[0].operator, 'crosses_below')
    assert.deepEqual(next.alerts.value[0].notificationChannels, ['in_app'])
    assert.equal(reopened.quoteCalls(), 0)
    assert.deepEqual(reopened.writes, [])
  } finally { next.dispose() }
})

test('context-menu creation uses the selected price directly', async () => {
  const test = setup(), c = test.controller
  try {
    await flush(); test.renderer.priceAlerts.hitAt = () => undefined
    const context = new Event('contextmenu'); Object.assign(context, { clientX: 100, clientY: 77.77 })
    test.host.dispatchEvent(context)
    const action = test.actions.find(item => item.id === 'opentrading-price-alert-0')
    assert.equal(action.when(), true); action.run()
    assert.equal(c.open.value, false); await flush()
    assert.equal(test.writes.length, 1); assert.equal(test.writes[0].create.threshold, 122.23)
    assert.equal(c.open.value, false)
  } finally { c.dispose() }
})

test('a failed quick add keeps the editor and target price available for retry', async () => {
  const { controller: c } = setup({ createAlert: async () => { throw new Error('Save failed') } })
  try {
    await flush(); await c.add({ symbolId: 'binance:spot:BTCUSDT', price: 100 })
    assert.equal(c.open.value, true)
    assert.equal(c.editing.value, true)
    assert.equal(c.form.price, '100')
    assert.equal(c.error.value, 'Save failed')
  } finally { c.dispose() }
})

test('a replay wick crossing triggers sound delivery even when both closes stay below the alert', async () => {
  const test = setup({}, { replay: true }), c = test.controller
  try {
    await flush(); await c.add({ symbolId: 'binance:spot:BTCUSDT', price: 100 })
    assert.equal(c.open.value, false)
    assert.equal(c.replayMode.value, true)
    assert.equal(c.alerts.value[0].lastValue, 90)
    test.minute(0)
    assert.equal(test.delivered.length, 1)
    assert.ok(test.delivered[0].payload.notificationChannels.includes('sound'))
    assert.equal(test.delivered[0].occurredAt, new Date(test.replay.now.value).toISOString())
    assert.deepEqual(c.alerts.value, [])
    assert.deepEqual(test.renderer.priceAlerts.alerts, [])
    test.minute(1)
    assert.equal(test.delivered.length, 1)
    assert.equal(test.quoteCalls(), 0)
    assert.deepEqual(test.writes, [])
  } finally { c.dispose() }
})

test('repeating replay alerts use replay minutes and do not reuse an old wick on a later candle', async () => {
  const test = setup({}, { replay: true }), c = test.controller
  try {
    await flush(); c.showSettings(); c.settingsForm.once = false; c.saveSettings(); c.open.value = false
    await c.add({ symbolId: 'binance:spot:BTCUSDT', price: 100 })
    test.minute(0); test.minute(0)
    assert.equal(test.delivered.length, 1)
    test.minute(1)
    assert.equal(test.delivered.length, 2)
    test.minute(2, { high: 99 })
    assert.equal(test.delivered.length, 2)
    assert.equal(c.alerts.value.length, 1)
    await c.remove(c.alerts.value[0]); test.minute(3)
    assert.equal(test.delivered.length, 2)
    assert.deepEqual(test.writes, [])
  } finally { c.dispose() }
})

test('replay alert baselines ignore candles revealed before creation and stay separate from live rules', async () => {
  const test = setup({}, { replay: true }), c = test.controller
  try {
    await flush(); test.minute(0)
    await c.add({ symbolId: 'binance:spot:BTCUSDT', price: 100 })
    test.minute(0)
    assert.equal(test.delivered.length, 0)
    test.replay.active.value = false
    assert.equal(c.alerts.value[0].id, 'A')
    test.minute(1)
    assert.equal(test.delivered.length, 0)
    test.replay.sessionId.value = 'session-2'; test.replay.active.value = true
    assert.deepEqual(c.alerts.value, [])
    assert.deepEqual(test.writes, [])
  } finally { c.dispose() }
})

test('replay crossing checks include lower wicks and opening gaps without inventing an intraminute order', () => {
  const matches = replayMatcher.replayPriceAlertMatches
  const bar = { open: 110, high: 112, low: 90, close: 110 }
  assert.equal(matches({ ...rule(), lastValue: 110 }, bar), true)
  assert.equal(matches({ ...rule(), operator: 'crosses_below', lastValue: 110 }, bar), true)
  assert.equal(matches({ ...rule(), lastValue: 90 }, { open: 105, high: 110, low: 104, close: 106 }), true)
  assert.equal(matches({ ...rule(), operator: 'crosses_above', lastValue: 110 }, { open: 110, high: 120, low: 90, close: 95 }), false)
})
