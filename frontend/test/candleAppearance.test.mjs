import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { browserSession } from './helpers/browserSession.mjs'

const source = readFileSync(new URL('../node_modules/@luxalgo/vela/dist/chunk-JSVCWYBF.js', import.meta.url), 'utf8')
const geometrySource = source.slice(source.indexOf('var CANDLE_BODY_MIN_SPACING'), source.indexOf('\nfunction aggregateCandleColumns'))
const { candleGeometry, candleTier, snapY } = new Function(`${geometrySource};return {candleGeometry,candleTier,snapY}`)()
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`)

test('native candle geometry keeps pixel-aligned thin wicks and a gap between neighboring bodies', () => {
  for (const dpr of [1, 1.25, 1.5, 2, 2.5]) for (const spacing of [1, 1.5, 2, 2.5, 3, 5, 14]) for (const scale of [.7, 1]) {
    const g = candleGeometry(27.35, spacing, dpr, scale)
    for (const value of [g.bodyX, g.bodyW, g.wickX, g.wickW]) close(value * dpr, Math.round(value * dpr))
    close(g.bodyX + g.bodyW / 2, g.wickX + g.wickW / 2)
    assert.ok(g.bodyW >= g.wickW && g.wickW * dpr >= 1)
    assert.ok(g.wickW * dpr <= Math.max(1, Math.floor(dpr)))
    if (spacing * dpr >= 2) assert.ok(g.bodyW * dpr <= Math.floor(spacing * dpr) - 1)
  }
  assert.equal(candleTier(2, 2), 'full')
  assert.equal(candleTier(2, 1), 'wick')
  assert.equal(candleTier(.8, 2), 'aggregate')
})

test('Canvas and WebGL candle bodies and wicks use identical square geometry without changing OHLC extrema', () => {
  function method(name, end) {
    const from = source.indexOf(`  ${name}(`), to = source.indexOf(end, from)
    assert.ok(from >= 0 && to > from)
    const paint = () => ({ up: '#089981', down: '#f23645', candle: { wickVisible: true, bodyVisible: true, borderVisible: false } })
    return new Function('candleTier', 'candleGeometry', 'snapY', 'effectiveCandlePaint', 'parseColor', `return ({${source.slice(from, to)}}).${name}`)(candleTier, candleGeometry, snapY, paint, color => color)
  }
  const draw = method('drawCandles', '\n  /**'), emit = method('emitCandles', '\n  /**')
  const bars = [{ time: 1, open: 100, high: 111, low: 92, close: 104 }, { time: 2, open: 104, high: 110, low: 90, close: 99 },
    { time: 3, open: 99, high: 99, low: 99, close: 99, volume: 0 },
    { time: 4, open: 99, high: 99, low: 99, close: 99, volume: 12 }]
  const before = structuredClone(bars)
  for (const inverted of [false, true]) for (const dpr of [1, 1.25, 2]) for (const spacing of [2, 3, 5, 14]) {
    const canvas = [], webgl = [], coords = { dpr, bodySpacing: () => spacing, logicalToX: i => 30.35 + i * spacing,
      priceToY: price => (inverted ? price - 80 : 120 - price) * 1.37 }
    const ctx = { fillRect(x, y, w, h) { canvas.push({ x, y, w, h, color: this.fillStyle }) } }
    const mesh = { rect(x, y, w, h, color) { webgl.push({ x, y, w, h, color }) } }
    const backend = { candleStructureAlpha: 1, candleBodyAlpha: 1, candleBodyScale: 1 }, scene = { style: { candle: {} } }, pane = { scale: {}, bounds: {} }
    draw.call(backend, ctx, scene, bars, 0, bars.length - 1, coords, pane, {}, new Map())
    emit.call(backend, mesh, scene, bars, 0, bars.length - 1, coords, pane, {}, new Map())
    assert.deepEqual(canvas, webgl)
    const full = candleTier(spacing, dpr) === 'full', stride = full ? 3 : 1
    assert.equal(canvas.length, bars.length * stride)
    bars.forEach((bar, index) => {
      const top = snapY(Math.min(coords.priceToY(bar.high), coords.priceToY(bar.low)), dpr)
      const bottom = snapY(Math.max(coords.priceToY(bar.high), coords.priceToY(bar.low)), dpr)
      close(canvas[index * stride].y, top)
      if (bar.high === bar.low) {
        const line = canvas[index * stride + (full ? 2 : 0)]
        close(line.y, top)
        close(line.h * dpr, 1)
        const geometry = candleGeometry(coords.logicalToX(index), spacing, dpr)
        close(line.w, full ? geometry.bodyW : geometry.wickW)
        return
      }
      const lower = canvas[index * stride + (full ? 1 : 0)]
      close(lower.y + lower.h, bottom)
      assert.ok(canvas.slice(index * stride, (index + 1) * stride).every(rect => rect.h >= 0))
    })
  }
  assert.deepEqual(bars, before)
})

test('workspace uses a compact visible Vela link and keeps candle data through zoom and theme changes', {
  timeout: 45_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1',
}, async () => {
  const session = await browserSession(), page = await session.page(await session.context())
  try {
    await page.viewport(1200, 820, 2)
    const initial = await page.evaluate(`
      const {ref,shallowRef}=await import('/test/helpers/vuePage.ts');
      const {createWorkspaceChart}=await import('/src/modules/chartWorkspace/workspaceChart.ts');
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      await import('/src/style.css');await import('/src/views/ChartWorkspace.vue');
      const catalog=[{id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',metadata:{mintick:.01},timeframes:['1h']}];
      const end=Math.floor(Date.now()/3600000)*3600000;
      window.bars=Array.from({length:1000},(_,i)=>({time:end-(1000-i)*3600000,closeTime:end-(999-i)*3600000,
        open:100+Math.sin(i/9)*7,high:112+Math.sin(i/9)*7,low:92+Math.sin(i/9)*7,close:104+Math.sin(i/9)*7,volume:20,closed:true}));
      chartApi.bars=async query=>({symbol:catalog[0],timeframe:'1h',source:'fixture',bars:bars.filter(bar=>bar.time<=Number(query.end??Infinity)).slice(-Number(query.limit??1000))});
      window.errors=[];window.addEventListener('error',event=>errors.push(event.message));window.theme=ref('dark');
      const host=document.createElement('div');host.className='cw-chart';document.querySelector('#app').className='chart-workspace cw-dark';document.querySelector('#app').append(host);
      window.controller=createWorkspaceChart({host:shallowRef(host),theme,dirty(){},refreshQuotes(){},log(){},onError:error=>errors.push(String(error))});controller.pause();controller.initialize(catalog);
      window.wait=async check=>{const end=performance.now()+8000;while(!check()){if(performance.now()>end)throw Error('Candle appearance did not settle: '+errors.join(';'));await new Promise(r=>setTimeout(r,20))}};
      window.settle=async()=>{await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
      await wait(()=>controller.workspace.value.active.chart.getVisibleRange());await settle();window.chart=controller.workspace.value.active.chart;
      const link=host.querySelector('.cw-chart-attribution'),bounds=link.getBoundingClientRect();
      return {links:host.querySelectorAll('.cw-chart-attribution').length,label:link.textContent,href:link.href,width:bounds.width,height:bounds.height,visible:bounds.width>0&&bounds.height>0,
        oldLogo:[...host.querySelectorAll('.vela-attr-symbol,.vela-attr-wordmark')].filter(node=>node.getBoundingClientRect().width>0&&node.getBoundingClientRect().height>0).length,errors};
    `)
    assert.equal(initial.links, 1)
    assert.equal(initial.label, 'Vela')
    assert.equal(initial.href, 'https://luxalgo.com/vela')
    assert.ok(initial.width < 50 && initial.height <= 24 && initial.visible)
    assert.equal(initial.oldLogo, 0)
    assert.deepEqual(initial.errors, [])
    if (process.env.OPENTRADING_CANDLE_SCREENSHOT) writeFileSync(process.env.OPENTRADING_CANDLE_SCREENSHOT, await page.screenshot())
    const zoomed = await page.evaluate(`
      const visible=chart.getVisibleRange();chart.setVisibleRange({from:bars[500].time,to:bars[999].time});await settle();
      const zoomed=chart.getVisibleRange();theme.value='light';await settle();
      const link=document.querySelector('.cw-chart-attribution');return {from:zoomed.from,to:zoomed.to,same:chart===controller.workspace.value.active.chart,label:link.textContent,visible:link.getBoundingClientRect().height>0,
        after:chart.getVisibleRange(),errors};
    `)
    assert.equal(zoomed.same, true)
    assert.equal(zoomed.visible, true)
    assert.equal(zoomed.label, 'Vela')
    assert.deepEqual(zoomed.after, { from: zoomed.from, to: zoomed.to })
    assert.deepEqual(zoomed.errors, [])
    if (process.env.OPENTRADING_CANDLE_SCREENSHOT) writeFileSync(process.env.OPENTRADING_CANDLE_SCREENSHOT.replace(/\.png$/, '-dense.png'), await page.screenshot())
  } finally { await page.evaluate('controller?.dispose()').catch(() => {}); await page.close(); await session.close() }
})
