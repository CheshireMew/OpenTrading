import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test, { after } from 'node:test'
import ts from 'typescript'
import { browserSession } from './helpers/browserSession.mjs'
import * as intervals from '../src/modules/chartWorkspace/intervals.mjs'
import * as tradeProfiles from '../src/modules/chartWorkspace/tradeVolumeProfile.mjs'

const MINUTE = 60000
const duration = timeframe => {
  const [, count, unit] = /^(\d+)([mhdw])$/.exec(timeframe)
  return Number(count) * ({ m: 1, h: 60, d: 1440, w: 10080 }[unit]) * MINUTE
}
const bar = (time, price = 100, volume = 10, size = MINUTE) => ({ time, open: price, close: price + .1, high: price + 1, low: price - 1, volume, closeTime: time + size, closed: true })
const code = ts.transpileModule(readFileSync(new URL('../src/modules/chartWorkspace/volumeProfile.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const wait = async check => {
  const end = Date.now() + 3000
  while (!check()) { if (Date.now() > end) throw new Error('Volume profile did not settle'); await new Promise(resolve => setTimeout(resolve, 10)) }
}
function fixture(options = {}) {
  let descriptor = { type: 'vpvr', title: 'VRVP', overlay: true, paneHint: 'price', inputsSchema: () => [] }
  const requests = [], pushes = [], statuses = []
  const main = options.main ?? Array.from({ length: 8 }, (_, i) => bar(i * 5 * MINUTE, 100 + i, 50, 5 * MINUTE))
  const minutes = options.sourceBars ?? options.minutes ?? Array.from({ length: 40 }, (_, i) => bar(i * MINUTE, 100 + i / 5))
  const load = async (query, signal) => {
    requests.push({ ...query, signal })
    if (options.load) return options.load(query, signal)
    return { bars: minutes.filter(item => item.time >= query.start && item.time < query.end).slice(0, query.limit) }
  }
  const modules = {
    '@luxalgo/vela/plugin': { getNativeIndicator: () => descriptor, registerNativeIndicator: value => { descriptor = value } },
    './marketIdentity': { fromVela: id => id.replace(/^(?:opentrading|replay\d*):/, ''), timeframes: { '1': '1m', '5': '5m', '15': '15m', '30': '30m', '60': '1h', '240': '4h', D: '1d', '1D': '1d', W: '1w', '1W': '1w', M: '1M', '1M': '1M' } },
    './replayModel': { periodDuration: duration, periodEnd: (time, tf) => time + duration(tf) },
    './api': { chartApi: { bars: load, replayBars: load } },
    './intervals.mjs':intervals,
    './tradeVolumeProfile.mjs':tradeProfiles,
  }
  const exports = {}
  new Function('require', 'exports', code)(name => { assert.ok(name in modules, name); return modules[name] }, exports)
  exports.registerVolumeProfileDefinition()
  const instance = descriptor.create()
  const context = { id: 'vpvr', data: { providerInstance: () => options.provider }, symbol: options.replay ? 'replay1:binance:spot:BTCUSDT' : 'opentrading:binance:spot:BTCUSDT',
    timeframe: options.timeframe ?? '5', live: !!options.live, bars: () => main, emit() {}, pushData: source => pushes.push(source), setStatus: status => statuses.push(status) }
  const runtime = exports.volumeProfileRuntime(context.data)
  runtime.visibleRange = () => options.range ?? { from: main[0].time, to: main.at(-1).time }
  runtime.replayTime = () => options.cutoff
  const start = () => instance.start(context, descriptor.defaultInputs())
  return { ...exports, descriptor, instance, context, runtime, requests, pushes, statuses, main, minutes, start, source: () => pushes.at(-1) }
}

test('minute profiles preserve volume and reveal concentrations erased by a coarse candle', () => {
  const { buildVolumeProfile } = fixture()
  const minuteBars = Array.from({ length: 5 }, (_, i) => ({ ...bar(i * MINUTE, i < 4 ? 91 : 109, 100), low: i < 4 ? 90 : 108, high: i < 4 ? 92 : 110 }))
  const fine = buildVolumeProfile(minuteBars, 160)
  const coarse = buildVolumeProfile([{ ...bar(0, 100, 500, 5 * MINUTE), low: 90, high: 110 }], 160)
  assert.equal(fine.rows.length, 160)
  assert.ok(Math.abs(fine.total - 500) < 1e-8)
  const lowVolume = profile => profile.rows.filter(row => row.price < 92).reduce((sum, row) => sum + row.up + row.down, 0)
  assert.ok(Math.abs(lowVolume(fine) / fine.total - .8) < 1e-8)
  assert.ok(Math.abs(lowVolume(coarse) / coarse.total - .1) < 1e-8)
  assert.equal(buildVolumeProfile([{ ...bar(0), volume: 0 }], 160), undefined)
  assert.equal(buildVolumeProfile([{ ...bar(0), high: NaN }], 160), undefined)
  assert.equal(buildVolumeProfile([{ ...bar(0), high: 100, low: 100, open: 100, close: 100 }], 160).total, 10)
})

test('visible windows include partial chart candles and stop at the replay clock', () => {
  const { volumeProfileWindow, main } = fixture()
  assert.deepEqual(volumeProfileWindow(main, { from: 2 * MINUTE, to: 9 * MINUTE }, '5m'), { from: 0, to: 10 * MINUTE })
  assert.deepEqual(volumeProfileWindow(main, { from: 2 * MINUTE, to: 9 * MINUTE }, '5m', 7 * MINUTE), { from: 0, to: 7 * MINUTE })
  assert.equal(volumeProfileWindow(main, { from: 50 * MINUTE, to: 60 * MINUTE }, '5m'), undefined)
})

test('tick profiles preserve measured aggressor volumes and use original prices beneath Heikin Ashi',()=>{
  const raw=[{...bar(0),key:'tick:0:0:1',open:100,high:100,low:100,close:100,volume:3,buyVolume:0,sellVolume:3},
    {...bar(0),key:'tick:0:1:1',open:102,high:102,low:102,close:102,volume:2,buyVolume:2,sellVolume:0}]
  const fx=fixture({main:raw.map(bar=>({...bar,high:999,low:1})),timeframe:'1T'})
  fx.runtime.sourceBars=()=>raw
  try{
    fx.start();assert.equal(fx.requests.length,0);assert.equal(fx.source().bars,raw)
    const profile=fx.buildVolumeProfile(fx.source().bars,10)
    assert.equal(profile.total,5);assert.equal(profile.rows.reduce((sum,row)=>sum+row.up,0),2);assert.equal(profile.rows.reduce((sum,row)=>sum+row.down,0),3)
  }finally{fx.instance.stop()}
})

test('profile source timeframes scale with the main chart instead of always requesting minutes', () => {
  const { volumeProfileTimeframe } = fixture()
  for (const [chart, expected] of Object.entries({ '1': '1m', '5': '1m', '15': '1m', '30': '5m', '60': '5m', '240': '15m', D: '1h', '1D': '1h', '1d': '1h', W: '4h', '1w': '4h', M: '1d', '1M': '1d','7m':'1m','2h':'5m','2d':'1h','3w':'4h' }))
    assert.equal(volumeProfileTimeframe(chart), expected, chart)
})

test('daily profiles page visible hourly candles without requesting minute history', async () => {
  const hour = 60 * MINUTE, day = 24 * hour
  const main = Array.from({ length: 90 }, (_, i) => bar(i * day, 100 + i, 240, day))
  const sourceBars = Array.from({ length: 90 * 24 }, (_, i) => bar(i * hour, 100 + i / 24, 10, hour))
  const fx = fixture({ main, sourceBars, timeframe: 'D', range: { from: 20 * day, to: 80 * day } })
  try {
    fx.start(); await wait(() => fx.statuses.at(-1) === 'idle')
    assert.equal(fx.source().timeframe, '1d'); assert.equal(fx.source().dataTimeframe, '1h')
    assert.equal(fx.requests.length, 2)
    assert.ok(fx.requests.every(query => query.timeframe === '1h' && query.start >= 20 * day && query.end <= 81 * day))
    assert.equal(fx.source().bars.length, 61 * 24)
  } finally { fx.instance.stop() }
})

test('daily replay waits for an hourly source candle to close and fetches it on the next hour', async () => {
  const hour = 60 * MINUTE, day = 24 * hour
  const options = { replay: true, cutoff: 25.5 * hour, timeframe: 'D',
    main: Array.from({ length: 3 }, (_, i) => bar(i * day, 100, 240, day)),
    sourceBars: Array.from({ length: 72 }, (_, i) => bar(i * hour, 100, 10, hour)) }
  const fx = fixture(options)
  try {
    fx.start(); await wait(() => fx.statuses.at(-1) === 'idle')
    assert.equal(fx.source().bars.length, 25)
    assert.equal(fx.requests[0].end, 25 * hour)
    options.cutoff = 26 * hour; fx.instance.onBars()
    await wait(() => fx.source().bars.length === 26)
    assert.equal(fx.requests.at(-1).start, 25 * hour)
    assert.ok(fx.requests.every(query => query.timeframe === '1h'))
    assert.ok(fx.source().bars.every(item => item.closeTime <= options.cutoff))
  } finally { fx.instance.stop() }
})

test('a 5-minute chart requests only visible 1-minute pages and reuses covered history', async () => {
  const main = Array.from({ length: 500 }, (_, i) => bar(i * 5 * MINUTE, 100, 50, 5 * MINUTE))
  const minutes = Array.from({ length: 2500 }, (_, i) => bar(i * MINUTE))
  const fx = fixture({ main, minutes, range: { from: 100 * MINUTE, to: 1200 * MINUTE } })
  try {
    fx.start(); await wait(() => fx.statuses.at(-1) === 'idle')
    assert.equal(fx.requests.length, 2)
    assert.ok(fx.requests.every(query => query.timeframe === '1m' && query.limit === 1000 && query.start >= 100 * MINUTE && query.end <= 1205 * MINUTE))
    assert.equal(fx.source().bars.length, 1105)
    fx.instance.onViewport({ from: 200 * MINUTE, to: 300 * MINUTE })
    await new Promise(resolve => setTimeout(resolve, 180))
    assert.equal(fx.requests.length, 2)
    fx.instance.onViewport({ from: 90 * MINUTE, to: 110 * MINUTE })
    await wait(() => fx.requests.length === 3 && fx.statuses.at(-1) === 'idle')
    assert.deepEqual([fx.requests[2].start, fx.requests[2].end], [90 * MINUTE, 100 * MINUTE])
  } finally { fx.instance.stop() }
})

test('1-minute charts reuse their candles without fetching another copy', async () => {
  const fx = fixture({ timeframe: '1', main: Array.from({ length: 20 }, (_, i) => bar(i * MINUTE)) })
  try {
    fx.start(); fx.instance.onBars()
    assert.equal(fx.source().bars, fx.main)
    assert.equal(fx.requests.length, 0)
  } finally { fx.instance.stop() }
})

test('replay excludes future minutes, including the unseen remainder of a 5-minute candle', async () => {
  const options = { replay: true, cutoff: 7 * MINUTE }
  const fx = fixture(options)
  try {
    fx.start(); await wait(() => fx.statuses.at(-1) === 'idle')
    assert.equal(fx.source().bars.length, 7)
    assert.ok(fx.requests.every(query => query.end <= 7 * MINUTE))
    options.cutoff = 8 * MINUTE; fx.instance.onBars()
    await wait(() => fx.source().bars.length === 8)
    assert.ok(fx.source().bars.every(item => item.closeTime <= options.cutoff))
    assert.equal(fx.requests.at(-1).start, 7 * MINUTE)
  } finally { fx.instance.stop() }
})

test('hiding aborts an outstanding page and discards its late response', async () => {
  let resolvePage
  const fx = fixture({ load: () => new Promise(resolve => { resolvePage = resolve }) })
  fx.start(); await wait(() => fx.requests.length === 1)
  fx.instance.suspend()
  assert.equal(fx.requests[0].signal.aborted, true)
  assert.equal(fx.source(), null)
  resolvePage({ bars: fx.minutes }); await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(fx.source(), null)
  fx.instance.stop()
})

test('live minute updates replace cumulative volume and a daily-only source does not fall back to coarse candles', async () => {
  let onMinute, resolvePage
  const provider = { resolve: async () => ({ timeframes: ['1m', '5m'] }), subscribe(symbol, timeframe, callback) { assert.equal(timeframe, '1m'); onMinute = callback; return () => { onMinute = undefined } } }
  const fx = fixture({ provider, live: true, load: () => new Promise(resolve => { resolvePage = resolve }) })
  try {
    fx.start(); await wait(() => !!resolvePage)
    onMinute({ ...fx.minutes[0], volume: 80 })
    resolvePage({ bars: fx.minutes }); await wait(() => fx.statuses.at(-1) === 'live')
    assert.equal(fx.source().bars[0].volume, 80, 'a late history response must not overwrite a newer live minute')
    const current = fx.source().bars[0], length = fx.source().bars.length
    onMinute({ ...current, volume: 100 }); onMinute({ ...current, volume: 120 })
    assert.equal(fx.source().bars.length, length)
    assert.equal(fx.source().bars[0].volume, 120)
    fx.runtime.paused = true; for (const activity of fx.runtime.actions) activity()
    assert.equal(onMinute, undefined)
    fx.runtime.paused = false; for (const activity of fx.runtime.actions) activity()
    await wait(() => !!onMinute)
    onMinute({ ...current, volume: 140 }); assert.equal(fx.source().bars[0].volume, 140)
  } finally { fx.instance.stop() }
  const daily = fixture({ provider: { resolve: async () => ({ timeframes: ['1d'] }) } })
  try {
    daily.start(); await wait(() => daily.statuses.at(-1) === 'idle')
    assert.equal(daily.requests.length, 0); assert.equal(daily.source().bars.length, 0)
  } finally { daily.instance.stop() }
})

let session
after(async () => { await session?.close() })
test('VRVP draws a fine left profile, hides, restores, and survives another chart constructor', {
  timeout: 45000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  session ??= await browserSession()
  const start = Date.UTC(2026, 10, 1)
  const price = i => 59000 + i * .35 + Math.sin(i / 40) * 80
  const minutes = Array.from({ length: 1750 }, (_, i) => ({ ...bar(start + i * MINUTE, price(i), 10 + i % 17),
    close: price(i + 1), high: Math.max(price(i), price(i + 1)) + 1, low: Math.min(price(i), price(i + 1)) - 1 }))
  const requests = []
  session.respond('/api/v1/chart-workspace/bars', req => {
    const query = new URL(req.url, 'http://localhost').searchParams; requests.push(Object.fromEntries(query))
    return { bars: minutes.filter(item => item.time >= Number(query.get('start')) && item.time < Number(query.get('end'))).slice(0, 1000) }
  })
  const page = await session.page(await session.context())
  try {
    await page.viewport(1440, 900)
    const result = await page.evaluate(`
      const {VelaWorkspace,getNativeIndicator}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const {WorkspaceRenderer,chartTheme}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const {registerVolumeProfileDefinition,upgradeVolumeProfileInputs,VOLUME_PROFILE_DEFAULTS}=await import('/src/modules/chartWorkspace/volumeProfile.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      await import('/src/style.css'); await import('/src/views/ChartWorkspace.vue');
      const shell=document.createElement('section');shell.className='chart-workspace cw-dark';shell.style.cssText='position:fixed;inset:0;display:flex';
      const host=document.createElement('div');host.className='cw-chart';host.style.cssText='flex:1;min-height:0';shell.append(host);document.body.append(shell);
      const minutes=input;const bars=Array.from({length:350},(_,i)=>{const group=minutes.slice(i*5,i*5+5);return {time:group[0].time,open:group[0].open,close:group.at(-1).close,high:Math.max(...group.map(b=>b.high)),low:Math.min(...group.map(b=>b.low)),volume:group.reduce((sum,b)=>sum+b.volume,0),closeTime:group.at(-1).closeTime,closed:true};});
      const workspace=new VelaWorkspace(host,{layout:'1',symbol:'opentrading:binance:spot:BTCUSDT',timeframe:'5',data:bars,live:false,volume:false,persist:false,watermark:false,renderer:WorkspaceRenderer,theme:chartTheme('dark'),animations:{pan:false,zoom:false,autoscale:false}});
      registerVolumeProfileDefinition();const descriptor=getNativeIndicator('vpvr');
      const otherHost=document.createElement('div');shell.append(otherHost);const other=new VelaWorkspace(otherHost,{symbol:'TEST',data:bars,live:false,persist:false,volume:false});await other.active.chart.ready();other.destroy();otherHost.remove();
      const preserved=descriptor===getNativeIndicator('vpvr');const chart=workspace.active.chart;await chart.ready();
      const traces=new Map(),proto=CanvasRenderingContext2D.prototype,fill=proto.fillRect,clear=proto.clearRect;
      proto.fillRect=function(x,y,w,h){if(this.fillStyle===VOLUME_PROFILE_DEFAULTS.upColor||this.fillStyle===VOLUME_PROFILE_DEFAULTS.downColor){if(!traces.has(this.canvas))traces.set(this.canvas,[]);traces.get(this.canvas).push({x,y,w,h,alpha:this.globalAlpha});}return fill.call(this,x,y,w,h);};
      proto.clearRect=function(...args){if(traces.has(this.canvas))traces.set(this.canvas,[]);return clear.apply(this,args);};
      const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const wait=async check=>{const end=performance.now()+10000;while(!check()){if(performance.now()>end)throw Error('VRVP did not paint');await settle();}};
      window.profileCleanup=()=>{proto.fillRect=fill;proto.clearRect=clear;workspace.destroy();shell.remove();};
      const handle=chart.addNativeIndicator('vpvr');chart.setVisibleRange({from:bars[260].time,to:bars.at(-1).time});
      await wait(()=>[...traces.values()].some(rects=>rects.length>50));
      const [canvas,rects]=[...traces].find(([,rects])=>rects.length>50);const geometry={minX:Math.min(...rects.map(r=>r.x)),maxX:Math.max(...rects.map(r=>r.x+r.w)),maxHeight:Math.max(...rects.map(r=>r.h)),rows:new Set(rects.map(r=>r.y)).size,alpha:Math.max(...rects.map(r=>r.alpha)),width:canvas.getBoundingClientRect().width};
      handle.setVisible(false);await settle();const hidden=traces.get(canvas).length;
      handle.setVisible(true);await wait(()=>traces.get(canvas).length>50);
      handle.setInputs({rows:24,widthPct:30,upColor:'#2962ff',downColor:'#f23645'});upgradeVolumeProfileInputs(chart);const upgraded=handle.inputValues();
      handle.setInputs({rows:128,widthPct:14,upColor:'#4f86b5',downColor:'#947a9e',profileVersion:1});upgradeVolumeProfileInputs(chart);const recolored=handle.inputValues();
      const saved=workspace.getState();handle.setInputs({rows:32});await workspace.applyState(saved);await settle();
      const restored=workspace.active.chart.indicators().find(h=>h.nativeType==='vpvr').inputValues();
      workspace.active.chart.indicators().find(h=>h.nativeType==='vpvr').setInputs({rows:160,widthPct:16});
      await wait(()=>[...traces.values()].some(rects=>rects.length>50));
      return {preserved,geometry,hidden,upgraded,recolored,restored};
    `, minutes)
    assert.equal(result.preserved, true)
    assert.equal(result.geometry.minX, 8)
    assert.ok(result.geometry.maxX < result.geometry.width * .2)
    assert.ok(result.geometry.maxHeight < 12)
    assert.ok(result.geometry.rows > 100)
    assert.ok(result.geometry.alpha > .65 && result.geometry.alpha <= .75)
    assert.equal(result.hidden, 0)
    assert.equal(result.upgraded.rows, 160); assert.equal(result.upgraded.widthPct, 16)
    assert.equal(result.recolored.upColor, '#3b8cff'); assert.equal(result.recolored.downColor, '#f4729a')
    assert.equal(result.restored.rows, 128); assert.equal(result.restored.widthPct, 14)
    assert.ok(requests.length > 0 && requests.every(query => query.timeframe === '1m'))
    if (process.env.OPENTRADING_TEST_ARTIFACTS) writeFileSync(path.join(process.env.OPENTRADING_TEST_ARTIFACTS, 'preview.png'), await page.screenshot())
  } finally { await page.evaluate('window.profileCleanup?.()').catch(() => {}); await page.close() }
})
