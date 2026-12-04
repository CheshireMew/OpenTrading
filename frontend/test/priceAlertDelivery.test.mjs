import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import * as vue from 'vue'

function delivery(t, background = false,technical=false) {
  const exports = {}, events = []
  global.window = { isSecureContext: true, dispatchEvent: event => events.push(event.type), focus() {} }
  const code = ts.transpileModule(fs.readFileSync(new URL('../src/modules/research/alertDelivery.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  new Function('require', 'exports', code)(id => id === 'vue' ? vue : id === './webPush' ? { backgroundPushOwnsNotification: () => background,backgroundPushOwnsTechnicalNotification:(id,version)=>technical&&id==='owned'&&version===2 } : {}, exports)
  t.after(() => { for (const notice of exports.alertNotices.value) exports.dismissAlertNotice(notice.id) })
  return { ...exports, events }
}
const event = (channels) => ({ id: 'price-event', title: 'BTC price alert', body: 'Price reached 100', payload: { notificationChannels: channels } })

test('active background price push keeps in-page delivery while avoiding a duplicate system notification',async t=>{
  const alerts=delivery(t,true),notifications=[]
  global.Notification=class {static permission='granted';constructor(){notifications.push(1)}}
  global.window.Notification=global.Notification
  const price=event(['in_app','windows']);price.payload.chartSymbolId='binance:spot:BTCUSDT'
  await alerts.deliverAlertEvent(price)
  assert.equal(alerts.alertNotices.value.length,1);assert.equal(notifications.length,0)
})

test('technical alerts retain system delivery while price-only background push is enabled',async t=>{
  const alerts=delivery(t,true),notifications=[]
  global.Notification=class {static permission='granted';constructor(){notifications.push(1)}}
  global.window.Notification=global.Notification
  const technical=event(['in_app','windows']);technical.payload.chartSymbolId='binance:spot:BTCUSDT';technical.payload.metric='chart_technical'
  await alerts.deliverAlertEvent(technical)
  assert.equal(notifications.length,1)
})

test('background technical ownership avoids a duplicate OS alert only for the saved rule version',async t=>{
  const alerts=delivery(t,true,true),notifications=[]
  global.Notification=class {static permission='granted';constructor(){notifications.push(1)}}
  global.window.Notification=global.Notification
  const technical=event(['in_app','windows']);technical.entityId='owned';technical.payload.metric='chart_technical';technical.payload.ruleVersion=2
  await alerts.deliverAlertEvent(technical);assert.equal(notifications.length,0);assert.equal(alerts.alertNotices.value.length,1)
  technical.payload.ruleVersion=3;await alerts.deliverAlertEvent(technical);assert.equal(notifications.length,1)
})

test('in-page alerts work without a system notification API', async t => {
  const alerts = delivery(t)
  await alerts.deliverAlertEvent(event(['in_app', 'windows']))
  assert.equal(alerts.alertNotices.value.length, 1)
  assert.ok(alerts.events.includes('opentrading:alert-triggered'))
  alerts.dismissAlertNotice('price-event')
  assert.equal(alerts.alertNotices.value.length, 0)
})

test('system notification and three-tone audio are delivered independently', async t => {
  const alerts = delivery(t), notifications = [], tones = []
  global.Notification = class {
    static permission = 'granted'
    constructor(title, options) { notifications.push({ title, ...options }) }
  }
  window.Notification = Notification
  global.AudioContext = class {
    state = 'running'; currentTime = 0; destination = {}
    createOscillator() { return { frequency: { value: 0 }, connect() {}, start() { tones.push(true) }, stop() {}, disconnect() {} } }
    createGain() { return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, disconnect() {} } }
  }
  await alerts.enableAlertDelivery(true, true)
  await alerts.deliverAlertEvent(event(['in_app', 'windows', 'sound']))
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].tag, 'price-event')
  assert.equal(tones.length, 3)
  Notification.permission = 'denied'
  await alerts.deliverAlertEvent({ ...event(['in_app', 'windows', 'sound']), id: 'next' })
  assert.equal(notifications.length, 1)
  assert.equal(tones.length, 6)
  assert.equal(alerts.alertNotices.value.length, 2)
})

test('quick add leaves notification permission to the explicit settings action', async t => {
  const alerts = delivery(t)
  let requests = 0
  global.Notification = class {
    static permission = 'default'
    static async requestPermission() { requests++; return 'granted' }
  }
  window.Notification = Notification
  await alerts.enableAlertDelivery(false, true, { requestPermission: false })
  assert.equal(requests, 0)
  await alerts.enableAlertDelivery(false, true)
  assert.equal(requests, 1)
  assert.equal(alerts.alertDeliveryStatus.value, '')
})

test('blocked autoplay cannot hold system or in-page notifications', async t => {
  const alerts = delivery(t), notifications = []
  global.Notification = class {
    static permission = 'granted'
    constructor(title, options) { notifications.push({ title, ...options }) }
  }
  window.Notification = Notification
  global.AudioContext = class {
    state = 'suspended'
    resume() { return new Promise(() => {}) }
  }
  await alerts.deliverAlertEvent({ id: 'blocked', title: 'Blocked audio', payload: { notificationChannels: ['in_app', 'sound', 'windows'] } })
  assert.equal(alerts.alertNotices.value.length, 1)
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].silent, false)
  assert.equal(alerts.alertDeliveryStatus.value, 'alertSoundBlocked')
})

test('an audio device failure still delivers the system notification and trigger event', async t => {
  const alerts = delivery(t), notifications = []
  global.Notification = class {
    static permission = 'granted'
    constructor(title, options) { notifications.push({ title, ...options }) }
  }
  window.Notification = Notification
  global.AudioContext = class {
    state = 'running'
    createOscillator() { throw new DOMException('Audio device unavailable') }
  }
  await alerts.deliverAlertEvent(event(['in_app', 'sound', 'windows']))
  assert.equal(alerts.alertNotices.value.length, 1)
  assert.equal(notifications[0].silent, false)
  assert.ok(alerts.events.includes('opentrading:alert-triggered'))
})

test('each in-page alert disappears eight seconds after its own arrival', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const alerts = delivery(t)
  await alerts.deliverAlertEvent({ ...event(['in_app']), id: 'first' })
  t.mock.timers.tick(4000)
  await alerts.deliverAlertEvent({ ...event(['in_app']), id: 'second' })
  t.mock.timers.tick(3999)
  assert.deepEqual(alerts.alertNotices.value.map(item => item.id), ['first', 'second'])
  t.mock.timers.tick(1)
  assert.deepEqual(alerts.alertNotices.value.map(item => item.id), ['second'])
  t.mock.timers.tick(4000)
  assert.deepEqual(alerts.alertNotices.value, [])
})

test('a replaced notice gets a fresh timeout and manual dismissal cancels expiry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const alerts = delivery(t)
  await alerts.deliverAlertEvent(event(['in_app']))
  t.mock.timers.tick(4000)
  await alerts.deliverAlertEvent(event(['in_app']))
  t.mock.timers.tick(4000)
  assert.equal(alerts.alertNotices.value.length, 1)
  alerts.dismissAlertNotice('price-event')
  assert.deepEqual(alerts.alertNotices.value, [])
  t.mock.timers.tick(8000)
  assert.deepEqual(alerts.alertNotices.value, [])
})
