import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { computed } from 'vue'
import { createI18n } from 'vue-i18n'
import ts from 'typescript'
import { payoffRatio } from '../src/modules/chartWorkspace/metrics.mjs'
import { createMessageTranslator } from '../src/modules/chartWorkspace/messageTranslation.mjs'
import { browserSession } from './helpers/browserSession.mjs'
import * as libraryLinker from '../src/modules/chartWorkspace/pineLibraries.mjs'

const zh = JSON.parse(fs.readFileSync(new URL('../src/i18n/zh-CN.json', import.meta.url))).chartWorkspace
const en = JSON.parse(fs.readFileSync(new URL('../src/i18n/en.json', import.meta.url))).chartWorkspace

const load = (path, modules) => {
  const source = fs.readFileSync(new URL('../src/modules/chartWorkspace/' + path, import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  const libraryExports={}
  if(path==='persistence.ts'){
    const libraryCode=ts.transpileModule(fs.readFileSync(new URL('../src/modules/chartWorkspace/pineLibraryCatalog.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
    new Function('require','exports',libraryCode)(()=>libraryLinker,libraryExports)
  }
  new Function('require', 'exports', code)(id => id === './canvasLayer' ? load('canvasLayer.ts', {}) : id === './pineLibraryCatalog' ? libraryExports : modules[id], exports)
  return exports
}

test('default candle spacing remains about 6px across chart widths and history depths', () => {
  const { readableCandleRange } = load('chartGrid.ts', {
    '@luxalgo/vela': { NativeRenderer: class {} }, '@luxalgo/vela/plugin': { registerRendererLayer() {}, registerRendererDefaults() {} },
    '@/theme/palette.mjs': {}, './priceAlertLayer': {}, './canvasLocale': {},
  })
  const interval = 15 * 60_000
  const bars = Array.from({ length: 1000 }, (_, index) => ({ time: index * interval }))
  for (const width of [360, 800, 1600, 2400]) {
    const range = readableCandleRange(bars, width)
    const spacing = width / ((range.to - range.from) / interval)
    assert.ok(spacing >= 6 && spacing <= 6.2, `width ${width}: ${spacing}`)
    assert.equal(range.to, bars.at(-1).time + 6 * interval)
    assert.equal(range.to - range.from, readableCandleRange(bars.slice(-500), width).to - readableCandleRange(bars.slice(-500), width).from)
  }
  assert.equal(readableCandleRange([], 800), null)
  assert.equal(readableCandleRange(bars, 0), null)
})

test('chart layers clear stale high-DPI frames, isolate mounts and clip in logical pixels', () => {
  const { createCanvasLayer, saveLayerContext } = load('canvasLayer.ts', {})
  const layer = createCanvasLayer(), events = []
  const context = { setTransform: (...a) => events.push(a), clearRect: (...a) => events.push(a),
    save() {}, scale: (...a) => events.push(a), beginPath() {}, rect: (...a) => events.push(a), clip() {} }
  context.canvas = { width: 800, height: 600, getContext: () => context }
  layer.mount(context.canvas)
  const ctx = layer.clear()
  saveLayerContext(ctx, { dpr: 2, width: 400 }, { top: 10, height: 90 })
  assert.deepEqual(events, [[1,0,0,1,0,0], [0,0,800,600], [2,2], [0,10,400,90]])
  layer.clear()
  assert.deepEqual(events.at(-1), [0,0,800,600])
  assert.equal(createCanvasLayer().clear(), null)
})

test('indicator picking follows strokes, gaps, steps and column bounds in the correct pane', () => {
  const { pickIndicator } = load('indicatorInteraction.ts', { '@luxalgo/vela/plugin': { registerRendererLayer() {} } })
  const point = (x, y) => ({ x, y, color: '#2962ff' })
  const line = { id: 'ema', kind: 'line', points: [point(20, 40), point(40, 60), null, point(70, 90), point(90, 100)],
    width: 2, top: 0, bottom: 120, right: 140, base: 120, halfWidth: 4 }
  assert.equal(pickIndicator([line], 30, 52), 'ema')
  assert.equal(pickIndicator([line], 55, 75), null, 'a gap is never a selectable connecting line')
  assert.equal(pickIndicator([line], 30, 85), null)
  assert.equal(pickIndicator([{ ...line, top: 80 }], 30, 50), null)
  const step = { ...line, kind: 'step', points: [point(20, 40), point(40, 80)] }
  assert.equal(pickIndicator([step], 30, 40), 'ema')
  assert.equal(pickIndicator([step], 40, 65), 'ema')
  assert.equal(pickIndicator([step], 30, 60), null, 'step plots do not contain a diagonal segment')
  const volume = { ...line, id: 'volume', kind: 'columns', points: [point(30, 35)], base: 120 }
  assert.equal(pickIndicator([volume], 31, 100), 'volume')
  assert.equal(pickIndicator([volume], 50, 100), null)
  assert.equal(pickIndicator([line, { ...line, id: 'front' }], 30, 50), 'front')
})

test('viewport migration binds the native renderer through the cell host, then preserves saved zoom', () => {
  const handlers = new Map(), host = {}, moves = [], events = new Map()
  let frames = 0
  const fullRange = { from: 5, to: 80 }
  const native = { hasReadableViewport: true, defaultCandleSpacing: 6, setDefaultCandleSpacing(value) { this.defaultCandleSpacing = value }, frameRecentCandles: () => frames++,
    viewportRange: () => fullRange, restoreViewport: range => moves.push(range), onBeforeSetBars() {} }
  const { bindWorkspaceRenderer } = load('persistence.ts', {
    '@luxalgo/vela/plugin': { registerStatePersistence(handler) { handlers.set(handler.key, handler) } },
    './pineCompatibility.mjs': {}, './chartPresentation': { DEFAULT_CANDLE_SPACING: 6, WorkspaceRenderer: { forHost: element => element === host ? native : undefined } },
    './marketIdentity': { fromVela: symbol => symbol },
    './priceChartTypes': { isPriceChart: () => false },
    './intervals.mjs': { isTickTimeframe: () => false },
  })
  // Vela's public chart.renderer is a control object, not the native renderer.
  const chart = { renderer: { get: key => key === 'priceStyle' ? 'candles' : undefined }, market: { symbol: 'opentrading:binance:spot:BTCUSDT' },
    getVisibleRange: () => ({ from: 10, to: 40 }), setVisibleRange: range => moves.push(range),
    on(event, callback) { events.set(event, callback); return () => events.delete(event) } }
  bindWorkspaceRenderer(chart, host)
  const handler = handlers.get('opentrading.viewport'), ctx = { chart }
  handler.restore({ version: 4, range: { from: 0, to: 1000 } }, ctx)
  assert.equal(frames, 1)
  events.get('load:end')()
  assert.equal(frames, 2)
  assert.equal(events.has('load:end'), false)
  const saved = handler.serialize(ctx)
  assert.deepEqual(saved, { version: 5, range: fullRange, defaultSpacing: 6 }, 'save the full viewport, including right padding beyond the last loaded candle')
  handler.restore(saved, ctx)
  events.get('load:end')()
  assert.equal(frames, 2)
  assert.deepEqual(moves, [saved.range, saved.range])
})

test('historical closed-trade totals distinguish average win/loss from profit factor', () => {
  // Two wins (80 + 20), one loss (-25) and three breakeven trades.
  const summary = Object.freeze({ grossprofit: 100, grossloss: -25, wintrades: 2,
    losstrades: 1, eventrades: 3, profit_factor: 4, openprofit: 9999, commission: 12 })
  assert.equal(payoffRatio(summary), 2)
  assert.equal(summary.profit_factor, 4)
  // Commission is already reflected according to the engine's accounting basis;
  // do not subtract it again or include open P&L / breakeven counts.
  assert.equal(payoffRatio({ ...summary, grossloss: 25 }), 2)
})

test('price scale persistence migrates older manual views and restores automatic scope without accepting invalid ranges', () => {
  const handlers = new Map(), restored = [], writes = []
  const scale = { range: null, onlyPrice: true, restore: range => restored.push(range) }
  load('persistence.ts', {
    '@luxalgo/vela/plugin': { registerStatePersistence(handler) { handlers.set(handler.key, handler) } },
    './pineCompatibility.mjs': {}, './chartPresentation': {},
    './marketIdentity': { fromVela: symbol => symbol.replace(/^(?:opentrading|replay\d*):/, '') },
  })
  const chart = { market: { symbol: 'opentrading:BTC' }, renderer: {
    get: () => scale, set: (feature, value) => { writes.push([feature, value]); scale.onlyPrice = value },
  } }
  const handler = handlers.get('opentrading.priceScale'), ctx = { chart }
  handler.restore({ version: 1, symbol: 'BTC', range: { min: 90, max: 110 } }, ctx)
  assert.deepEqual(restored, [{ min: 90, max: 110 }])
  assert.deepEqual(writes, [['scalePriceOnly', true]])
  handler.restore({ version: 2, symbol: 'BTC', range: null, onlyPrice: false }, ctx)
  assert.deepEqual(restored.at(-1), null)
  assert.deepEqual(handler.serialize(ctx), { version: 2, symbol: 'BTC', range: null, onlyPrice: false })
  for (const invalid of [undefined, {}, { version: 3, symbol: 'BTC', range: null },
    { version: 2, symbol: 'BTC', range: { min: 110, max: 90 } },
    { version: 2, symbol: 'BTC', range: { min: NaN, max: 110 } },
    { version: 2, symbol: 'BTC', range: null, onlyPrice: 'false' }]) handler.restore(invalid, ctx)
  assert.equal(restored.length, 2)
  assert.equal(writes.length, 2)
})

test('one-sided trades and missing historical evidence have no observed win/loss ratio', () => {
  for (const summary of [undefined, {},
    { grossprofit: 100, grossloss: 0, wintrades: 2, losstrades: 0 },
    { grossprofit: 0, grossloss: -25, wintrades: 0, losstrades: 1 },
    { grossprofit: 100, grossloss: -25, wintrades: null, losstrades: 1 },
    { grossprofit: Infinity, grossloss: -25, wintrades: 2, losstrades: 1 },
  ]) assert.equal(payoffRatio(summary), null)
})

test('locale switches update labels and saved diagnostics while retaining source details', () => {
  const i18n = createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zh, en } })
  const translate = createMessageTranslator([zh, en], (key, params) => i18n.global.t(key, params))
  const display = computed(() => [i18n.global.t('payoffRatio'), translate('原版脚本只读，请另存副本')])
  assert.deepEqual(display.value, ['盈亏比', zh.readonlyCopy])
  i18n.global.locale.value = 'en'
  assert.deepEqual(display.value, ['Average win / loss', en.readonlyCopy])
  assert.equal(translate('Error: 暂不支持 OCA 订单联动（第 8 行，第 3 列）'),
    'OCA order groups are unsupported (line 8, column 3)')
  assert.equal(translate('ETH 不支持 1m 周期'), 'ETH does not support the 1m timeframe')
  assert.equal(translate('脚本编译失败（第 2 行，第 4 列）：Unexpected token "原版"'),
    'Script compilation failed (line 2, column 4): Unexpected token "原版"')
  const log = translate('我的测试 v2 已在 c1 运行')
  assert.equal(log, '我的测试 v2 is running on c1')
  assert.equal(translate('Unknown compiler error: "我的指标"'), 'Unknown compiler error: "我的指标"')
  i18n.global.locale.value = 'zh-CN'
  assert.equal(translate(log), '我的测试 v2 已在 c1 运行')
  assert.deepEqual(display.value, ['盈亏比', zh.readonlyCopy])
})

test('workspace messages compile with matching placeholders in both locales', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  const errors = []
  const i18n = createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zh, en },
    onError: error => errors.push(error) })
  for (const locale of ['zh-CN', 'en']) {
    i18n.global.locale.value = locale
    for (const [key, message] of Object.entries(locale === 'en' ? en : zh)) {
      const names = [...message.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
      const expected = [...zh[key].matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
      assert.deepEqual(names, expected, key)
      assert.ok(i18n.global.t(key, Object.fromEntries(names.map(name => [name, 'sample']))))
    }
  }
  assert.deepEqual(errors, [])
})

let session
after(async () => { await session?.close() })
const browserOptions = { timeout: 45_000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER }
async function withCharts(body, viewport) {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    if(viewport)await page.viewport(...viewport)
    return await page.evaluate(`
      const { ref, shallowRef } = await import('/test/helpers/vuePage.ts');
      const { createWorkspaceChart } = await import('/src/modules/chartWorkspace/workspaceChart.ts');
      const { chartApi } = await import('/src/modules/chartWorkspace/api.ts');
      const i18n = (await import('/src/i18n/index.ts')).default;
      await import('/src/style.css');
      await import('/src/views/ChartWorkspace.vue');
      i18n.global.locale.value = 'zh-CN';
      const catalog = [
        { id: 'binance:spot:BTCUSDT', symbol: 'BTCUSDT', name: 'BTC/USDT', exchange: 'binance', market: 'spot',
          currency: 'USDT', timezone: 'Etc/UTC', session: '24x7', metadata: { mintick: 0.01 },
          timeframes: ['1m','5m','15m','30m','1h','4h','1d','1w','1M'] },
        { id: 'index:SP500', symbol: 'SP500', name: 'S&P 500', exchange: 'index', market: 'index',
          currency: 'USD', close_only: true, timeframes: ['1d','1w','1M'] },
      ];
      chartApi.bars = async query => {
        const step = { '1m':60000, '5m':300000, '15m':900000, '30m':1800000, '1h':3600000,
          '4h':14400000, '1d':86400000, '1w':604800000, '1M':2592000000 }[query.timeframe];
        const end = Math.floor(Number(query.end ?? Date.now()) / step) * step;
        const count = Number(query.limit ?? 1000);
        return { symbol: catalog.find(item => item.id === query.symbol), timeframe: query.timeframe, source: 'fixture',
          bars: Array.from({ length: count }, (_, index) => ({ time: end - (count - index) * step,
            closeTime: end - (count - index - 1) * step, open: 100 + index % 10, high: 112, low: 98,
            close: 101 + index % 10, volume: 20, closed: true })) };
      };
      const shell = document.createElement('section');
      shell.className = 'chart-workspace cw-dark'; shell.style.cssText = 'width:1280px;height:800px';
      const host = document.createElement('div'); host.className = 'cw-chart'; shell.append(host); document.body.append(shell);
      const errors = []; let dirtyCount = 0;
      const controller = createWorkspaceChart({ host: shallowRef(host), theme: ref('dark'),
        dirty() { dirtyCount++; }, refreshQuotes() {}, log() {}, onError: error => errors.push(String(error)) });
      controller.pause(); controller.initialize(catalog); await controller.setLayout('4');
      const workspace = controller.workspace.value;
      const waitFor = async check => { const end = performance.now() + 5000;
        while (!check()) { if (performance.now() > end) throw Error('Chart interaction did not settle');
          await new Promise(resolve => setTimeout(resolve, 20)); } };
      const settle = async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); };
      const field = id => workspace.cells().find(cell => cell.id === id).host.querySelector('.cw-cell-timeframe');
      const values = () => workspace.cells().map(cell => cell.timeframe);
      const choose = (id, value) => { const select = field(id); select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true })); };
      try { await waitFor(() => workspace.cells().every(cell => cell.chart.getVisibleRange())); await settle();
        ${body}
      } finally { controller.dispose(); shell.remove(); }
    `)
  } finally { await page.close() }
}

test('default candle spacing inputs stay synchronized and persist per chart through reset and reopening', browserOptions, async () => {
  const result = await withCharts(`
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    const cell = workspace.active, chart = cell.chart, renderer = WorkspaceRenderer.forHost(cell.host);
    cell.resetView(); await settle();
    chart.renderer.openSettings('Symbol'); await settle();
    const controls = () => host.querySelector('.cw-number-slider');
    await waitFor(() => controls());
    const number = controls().querySelector('input[type=number]'), slider = controls().querySelector('input[type=range]');
    const read = () => ({ number: Number(number.value), slider: Number(slider.value),
      preferred: renderer.defaultCandleSpacing, actual: renderer.coords.getViewport().barSpacing });
    const initial = read(), beforeDirty = dirtyCount;
    slider.value = '10.5'; slider.dispatchEvent(new Event('input', { bubbles: true })); await settle();
    const dragged = read(), savedImmediately = dirtyCount > beforeDirty;
    number.value = '18'; number.dispatchEvent(new Event('input', { bubbles: true })); await settle();
    const typed = read();
    number.value = ''; number.dispatchEvent(new Event('input', { bubbles: true }));
    const empty = renderer.defaultCandleSpacing;
    number.dispatchEvent(new Event('blur')); const blurred = read();
    number.value = '1'; number.dispatchEvent(new Event('input', { bubbles: true })); number.dispatchEvent(new Event('change'));
    const minimum = read();
    number.value = '99'; number.dispatchEvent(new Event('input', { bubbles: true })); number.dispatchEvent(new Event('blur'));
    const maximum = read();
    number.value = '12.5'; number.dispatchEvent(new Event('input', { bubbles: true })); await settle();
    const configured = read(), saved = JSON.parse(JSON.stringify(controller.snapshot()));
    const independent = workspace.cells().filter(item => item.id !== cell.id)
      .every(item => WorkspaceRenderer.forHost(item.host).defaultCandleSpacing === 6);
    const rows = renderer.barsSnapshot;
    chart.setVisibleRange({ from: rows.at(-12).time, to: rows.at(-1).time }); await settle();
    const zoomed = renderer.coords.getViewport().barSpacing;
    cell.resetView(); await settle(); const reset = read();
    i18n.global.locale.value = 'en'; await settle(); const english = number.getAttribute('aria-label');
    host.querySelector('.vela-dialog--settings .vela-dialog-close').click(); await settle();
    workspace.setActiveCell(cell.id); await controller.setPeriod('15'); await chart.historyComplete();
    cell.resetView(); await settle(); const period = renderer.defaultCandleSpacing;
    const reopenedHost = document.createElement('div'); reopenedHost.className = 'cw-chart';
    reopenedHost.style.cssText = 'width:1280px;height:700px'; shell.append(reopenedHost);
    const reopened = createWorkspaceChart({ host: shallowRef(reopenedHost), theme: ref('dark'),
      dirty() {}, refreshQuotes() {}, log() {}, onError: error => errors.push(String(error)) });
    let fresh;
    try {
      reopened.pause(); reopened.initialize(catalog); reopened.restore({ state: saved });
      const active = reopened.workspace.value.active;
      await waitFor(() => active.chart.getVisibleRange()); await active.chart.historyComplete(); await settle();
      const native = WorkspaceRenderer.forHost(active.host);
      active.resetView(); await settle();
      fresh = { preferred: native.defaultCandleSpacing, actual: native.coords.getViewport().barSpacing,
        saved: reopened.snapshot().charts.find(item => item.id === active.id).ext['opentrading.viewport'].defaultSpacing };
      active.chart.renderer.openSettings('Symbol'); await settle();
      const defaults = [...reopenedHost.querySelectorAll('.vela-dialog--settings button')]
        .find(button => button.textContent.trim() === 'Reset defaults');
      defaults.click(); await settle(); fresh.factoryDefault = native.defaultCandleSpacing;
    } finally { reopened.dispose(); reopenedHost.remove(); }
    return { initial, dragged, typed, empty, blurred, minimum, maximum, configured, independent, savedImmediately,
      zoomed, reset, period, english, fresh, errors };
  `, [1440, 900])
  const matches = (state, expected) => {
    assert.equal(state.preferred, expected)
    assert.equal(state.number, expected)
    assert.equal(state.slider, expected)
    assert.ok(Math.abs(state.actual - expected) < 1, JSON.stringify(state))
  }
  matches(result.initial, 6); matches(result.dragged, 10.5); matches(result.typed, 18)
  assert.equal(result.empty, 18); matches(result.blurred, 18)
  matches(result.minimum, 2); matches(result.maximum, 40); matches(result.configured, 12.5)
  assert.equal(result.independent, true); assert.equal(result.savedImmediately, true)
  assert.ok(result.zoomed > result.reset.actual * 2); matches(result.reset, 12.5)
  assert.equal(result.period, 12.5); assert.equal(result.english, 'Default candle spacing (px)')
  assert.equal(result.fresh.preferred, 12.5); assert.equal(result.fresh.saved, 12.5)
  assert.ok(Math.abs(result.fresh.actual - 12.5) < 1, JSON.stringify(result.fresh))
  assert.equal(result.fresh.factoryDefault, 6)
  assert.deepEqual(result.errors, [])
})

test('chart body inversion turns a W into an M, toggles back and saves the selected chart scale', browserOptions, async () => {
  const result = await withCharts(`
    shell.style.cssText += ';position:fixed;top:0;left:0';
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    const cell = workspace.cells()[0], chart = cell.chart, renderer = WorkspaceRenderer.forHost(cell.host);
    const bars = [120,100,115,100,120].map((close,index) => ({ time: Date.UTC(2026,10,1) + index * 3600000,
      open: close - 2, high: close + 4, low: close - 4, close, volume: 20 }));
    await chart.setMarket({data:bars});
    chart.setVisibleRange({from:bars[0].time-3600000,to:bars.at(-1).time+3600000});
    renderer.restorePriceScale({min:90,max:130}); await settle();
    const read = () => {
      const pane = renderer.scene.panes.get('price'), rect = renderer.cursorSurface.plot.getBoundingClientRect();
      const y = bars.map(bar => renderer.coords.priceToY(bar.close,pane.scale,pane.bounds));
      return { y, x: bars.map((_,i) => renderer.coords.logicalToX(i)), range: chart.getVisibleRange(),
        bars: JSON.parse(JSON.stringify(renderer.sourceBars)),
        price: renderer.priceAtClient(rect.left+renderer.coords.width*.5,rect.top+y[2]) };
    };
    const open = async (axis = false) => {
      const rect = renderer.cursorSurface.plot.getBoundingClientRect(), pane = renderer.scene.panes.get('price');
      renderer.cursorSurface.canvas.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,
        clientX: axis ? rect.right-10 : rect.left+renderer.coords.width*.5,
        clientY: rect.top+pane.bounds.top+pane.bounds.height*.5}));
      await waitFor(() => document.querySelector('[data-vei-id="invert"]')); await settle();
      return document.querySelector('[data-vei-id="invert"]');
    };
    const before = read(), first = await open(), label = first.querySelector('.vela-menu-label').textContent;
    const unchecked = !first.hasAttribute('data-checkmark'), dirtyBefore = dirtyCount;
    first.click(); await settle();
    const inverted = read(), saved = controller.snapshot();
    const dirty = dirtyCount > dirtyBefore;
    const otherCharts = workspace.cells().slice(1).every(cell => !cell.chart.renderer.get('invertScale'));
    const axisChecked = (await open(true)).hasAttribute('data-checkmark');
    const second = await open(), checked = second.hasAttribute('data-checkmark');
    second.click(); await settle(); const restored = read(), off = !chart.renderer.get('invertScale');
    controller.restore({state:saved}); await settle();
    const persisted = chart.renderer.get('invertScale'), restoredChecked = (await open()).hasAttribute('data-checkmark');
    return {before,inverted,restored,label,unchecked,checked,axisChecked,otherCharts,dirty,off,persisted,restoredChecked,errors};
  `, [1440, 900])
  assert.equal(result.label, '反转图表')
  for (const key of ['unchecked','checked','axisChecked','otherCharts','dirty','off','persisted','restoredChecked'])
    assert.equal(result[key], true, key)
  assert.ok(result.before.y[1] > result.before.y[2] && result.before.y[3] > result.before.y[2], 'normal W bottom')
  assert.ok(result.inverted.y[1] < result.inverted.y[2] && result.inverted.y[3] < result.inverted.y[2], 'inverted M top')
  assert.deepEqual(result.inverted.x, result.before.x)
  assert.deepEqual(result.inverted.range, result.before.range)
  assert.deepEqual(result.inverted.bars, result.before.bars)
  assert.deepEqual(result.restored.y, result.before.y)
  for (const state of [result.before,result.inverted,result.restored]) assert.ok(Math.abs(state.price-115)<1e-6)
  assert.deepEqual(result.errors, [])
})

test('price-axis modes update painted candles, labels and cursor prices after manual scaling', browserOptions, async () => {
  const result = await withCharts(`
    shell.style.cssText+=';position:fixed;top:0;left:0';
    await controller.setLayout('1'); await settle();
    const cell=workspace.active,chart=cell.chart;
    const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
    const renderer=WorkspaceRenderer.forHost(cell.host);
    const levels=[10,20,40,80,100,150,200,300,400,600,800,1000];
    const bars=levels.map((price,i)=>({time:Date.UTC(2026,10,1)+i*86400000,open:price*.92,high:price*1.05,low:price*.9,close:price,volume:1}));
    await chart.setMarket({data:bars});chart.setVisibleRange({from:bars[0].time,to:bars.at(-1).time});await settle();
    const backend=renderer.backend,coords=renderer.coords;
    const textContext=renderer.chrome.ctx;
    const render=backend.render,project=coords.priceToY,text=textContext.fillText;
    let painting=false,paintedY,labels=[];
    backend.render=function(...args){painting=true;try{return render.apply(this,args);}finally{painting=false;}};
    coords.priceToY=function(price,...args){const y=project.call(this,price,...args);if(painting&&price===100)paintedY=y;return y;};
    textContext.fillText=function(value,x,...args){if(x>=coords.width)labels.push(String(value));return text.call(this,value,x,...args);};
    const read=()=>{
      const pane=renderer.scene.panes.get('price'),rect=renderer.cursorSurface.canvas.getBoundingClientRect();
      return {y:paintedY,labels:[...new Set(labels)],bounds:[pane.scale.min,pane.scale.max],log:!!pane.scale.log,
        price:renderer.priceAtClient(rect.left+coords.width*.5,rect.top+paintedY),manual:chart.renderer.get('autoScale')===false};
    };
    const choose=async choice=>{
      const canvas=renderer.cursorSurface.canvas,rect=canvas.getBoundingClientRect();
      canvas.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:rect.right-12,clientY:rect.top+rect.height*.45}));
      const selector='[data-vei-id="scale:'+choice+'"]';
      await waitFor(()=>document.querySelector(selector));
      paintedY=undefined;labels=[];document.querySelector(selector).click();
      await waitFor(()=>paintedY!==undefined);await settle();return read();
    };
    try {
      const linear=await choose('regular'),percent=await choose('percent'),indexed=await choose('indexed');
      const log=await choose('log');
      const screenshots=${Boolean(process.env.OPENTRADING_SCALE_SCREENSHOTS)}?{log:renderer.screenshot()}:undefined;
      await choose('regular');if(screenshots)screenshots.linear=renderer.screenshot();
      chart.renderer.set('autoScale',false);await settle();
      const negativeWindow=read().bounds[0]<=0,frozenLog=await choose('log');
      const positiveBounds=[...frozenLog.bounds],frozenLinear=await choose('regular'),restoredLog=await choose('log');
      chart.renderer.applyConfig({priceScale:{log:false}});await settle();const configLinear=read();
      chart.renderer.applyConfig({priceScale:{log:true}});await settle();const configLog=read();
      const state=controller.snapshot();chart.renderer.set('logScale',false);await settle();controller.restore({state});await settle();
      // A restored right margin can put the sample candle offscreen. Keep it
      // visible so this check reads a newly painted price, rather than stale geometry.
      chart.setVisibleRange({from:bars[0].time,to:bars.at(-1).time});
      await waitFor(()=>Math.abs(paintedY-configLog.y)<1e-6);await settle();
      const restored=read();
      return {linear,percent,indexed,log,negativeWindow,frozenLog,frozenLinear,restoredLog,positiveBounds,configLinear,configLog,restored,screenshots,errors};
    }finally{backend.render=render;coords.priceToY=project;textContext.fillText=text;}
  `,[1440,900])
  assert.ok(result.percent.labels.some(label=>label.includes('%')))
  assert.ok(!result.indexed.labels.some(label=>label.includes('%')))
  assert.notDeepEqual(result.indexed.labels,result.linear.labels)
  assert.ok(Math.abs(result.percent.y-result.linear.y)<1e-6)
  assert.ok(Math.abs(result.indexed.y-result.linear.y)<1e-6)
  assert.ok(Math.abs(result.log.y-result.linear.y)>100)
  assert.equal(result.negativeWindow,true)
  assert.equal(result.frozenLog.log,true)
  assert.equal(result.frozenLog.manual,true)
  assert.ok(result.frozenLog.bounds[0]>0)
  assert.ok(Math.abs(result.frozenLog.y-result.linear.y)>100)
  for(const key of ['frozenLinear','restoredLog','configLinear','configLog'])assert.deepEqual(result[key].bounds,result.positiveBounds)
  assert.ok(Math.abs(result.frozenLinear.y-result.restoredLog.y)>100)
  assert.equal(result.configLinear.log,false);assert.equal(result.configLog.log,true);assert.equal(result.restored.log,true)
  for(const key of ['linear','percent','indexed','log','frozenLog','frozenLinear','restoredLog','configLinear','configLog','restored'])
    assert.ok(Math.abs(result[key].price-100)<1e-6,key+' cursor price differs from the painted candle')
  assert.deepEqual(result.errors,[])
  if(result.screenshots)for(const [name,data] of Object.entries(result.screenshots))
    await fs.promises.writeFile(process.env.OPENTRADING_SCALE_SCREENSHOTS+'/'+name+'.png',Buffer.from(data.split(',')[1],'base64'))
})

test('automatic price scaling follows visible candles, isolates distant study levels and retains the selected scope', browserOptions, async () => {
  const result = await withCharts(`
    shell.style.cssText += ';position:fixed;top:0;left:0';
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    const { registerNativeIndicator } = await import('/test/helpers/nativeIndicatorsPage.ts');
    await controller.setLayout('1'); await settle();
    const cell = workspace.active, chart = cell.chart, renderer = WorkspaceRenderer.forHost(cell.host);
    const step = 3600000, start = Date.now() - 200 * step;
    const bars = Array.from({ length: 180 }, (_, i) => ({ time: start + i * step, open: 100, close: 101,
      high: i < 130 ? 500 : 104 + i % 3, low: i < 130 ? 20 : 98, volume: 20 }));
    await chart.setMarket({ data: bars });
    const read = () => { const scale = renderer.scene.panes.get('price').scale;
      return { min: scale.min, max: scale.max, log: !!scale.log }; };
    const span = value => value.max - value.min;
    const show = async (from, to) => { chart.setVisibleRange({ from: bars[from].time, to: bars[to].time }); await settle(); return read(); };
    const initialScope = chart.renderer.get('scalePriceOnly');
    const wide = await show(0, 179), narrow = await show(145, 179), panned = await show(0, 25);
    await show(145, 179);
    registerNativeIndicator({ type: 'opentrading-scale-fixture', title: 'Distant level', overlay: true,
      inputsSchema: () => [], defaultInputs: () => ({}), create() {
        let ctx; const paint = () => ctx.emit({ series: [{ id: 'far', title: 'Far', kind: 'line',
          points: ctx.bars().map((_, index) => ({ value: 5000 + index })), style: { color: '#ff8800', width: 1, lineStyle: 'solid' } }],
          priceLines: [{ id: 'far-level', price: 10000, title: 'Far level', color: '#ff8800', width: 1, lineStyle: 'solid' }] });
        return { start(value) { ctx = value; paint(); }, onBars: paint, stop() {} };
      } });
    const far = chart.addNativeIndicator('opentrading-scale-fixture');
    await waitFor(() => renderer.scene.indicators.get(far.id)?.series.length); await settle();
    const isolated = read();
    const menu = async id => {
      const canvas = [...cell.host.querySelectorAll('canvas')].find(el => getComputedStyle(el).pointerEvents !== 'none');
      const rect = renderer.cursorSurface.plot.getBoundingClientRect(), pane = renderer.scene.panes.get('price');
      canvas.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2,
        clientX: rect.right - 10, clientY: rect.top + pane.bounds.top + pane.bounds.height * .5 }));
      const selector = '[data-vei-id="' + id + '"]'; await waitFor(() => document.querySelector(selector));
      const label = document.querySelector(selector).textContent; document.querySelector(selector).click(); await settle(); return label;
    };
    await new Promise(resolve => setTimeout(resolve, 350)); const beforeDirty = dirtyCount;
    const scopeLabel = await menu('toggle:scalePriceOnly');
    const included = read(), scopeSaved = dirtyCount > beforeDirty;
    const saved = JSON.parse(JSON.stringify(controller.snapshot()));
    await menu('toggle:scalePriceOnly'); const isolatedAgain = read();
    controller.restore({ state: saved }); await settle();
    const restoredScope = chart.renderer.get('scalePriceOnly'), restoredRange = read();
    chart.renderer.set('scalePriceOnly', true); await settle();
    far.moveTo({ pane: 'price', ownScale: true }); await settle();
    chart.renderer.set('autoScale', { pane: 'price', value: false }); await settle();
    const frozen = read();
    await show(0, 20); const ownBefore = { ...renderer.scene.indicatorScales.get(far.id).scale };
    await show(145, 179); const ownAfter = { ...renderer.scene.indicatorScales.get(far.id).scale }, stillFrozen = read();
    chart.renderer.set('autoScale', { pane: 'price', value: true });
    far.moveTo({ pane: 'price', ownScale: false }); await settle();
    const candleBeforeResize = read(); shell.style.height = '640px'; await settle();
    const resized = read();
    chart.renderer.set('logScale', true); await settle(); const logarithmic = read();
    chart.renderer.set('logScale', false); chart.renderer.set('scaleMode', 'percent'); await settle(); const percent = read();
    chart.renderer.set('scaleMode', 'price');
    renderer.updateBar({ ...bars.at(-1), high: 140, close: 135 });
    // The forming candle eases toward its new high over several paints. Wait
    // for the actual scale, rather than assuming two frames finish that motion.
    await waitFor(() => read().max >= 140 && read().max < 200); const tick = read();
    const auto = chart.renderer.get('autoScale');
    return { initialScope, wide, narrow, panned, isolated, included, isolatedAgain, scopeLabel, scopeSaved,
      restoredScope, restoredRange, frozen, stillFrozen, ownBefore, ownAfter, candleBeforeResize, resized, logarithmic, percent, tick, auto, errors };
  `, [1440, 900])
  const span = range => range.max - range.min
  assert.equal(result.initialScope, true)
  assert.ok(span(result.narrow) < span(result.wide) / 20, 'zooming into quiet candles expands them vertically')
  assert.ok(span(result.panned) > span(result.narrow) * 20, 'panning to volatile history refits the visible extremes')
  assert.deepEqual(result.isolated, result.narrow)
  assert.ok(result.included.max >= 10000, 'the optional combined scope includes study levels')
  assert.deepEqual(result.isolatedAgain, result.narrow)
  assert.match(result.scopeLabel, /仅按价格走势缩放/)
  assert.equal(result.scopeSaved, true)
  assert.equal(result.restoredScope, false)
  assert.deepEqual(result.restoredRange, result.included)
  assert.deepEqual(result.stillFrozen, result.frozen)
  assert.notDeepEqual(result.ownAfter, result.ownBefore, 'an independent indicator scale keeps adapting while the main scale is frozen')
  assert.deepEqual(result.resized, result.candleBeforeResize)
  assert.equal(result.logarithmic.log, true)
  assert.ok(result.logarithmic.min > 0 && result.logarithmic.max < 120)
  assert.deepEqual(result.percent, result.narrow)
  assert.ok(result.tick.max >= 140 && result.tick.max < 200, JSON.stringify({ tick: result.tick, narrow: result.narrow, auto: result.auto }))
  assert.equal(result.auto, true)
  assert.deepEqual(result.errors, [])
})

test('price-axis menus reset only the chosen pane and expose automatic state without changing time zoom', browserOptions, async () => {
  const result = await withCharts(`
    shell.style.cssText += ';position:fixed;top:0;left:0';
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    await controller.setLayout('1'); await settle();
    const cell = workspace.active, chart = cell.chart, renderer = WorkspaceRenderer.forHost(cell.host);
    const volume = chart.addNativeIndicator('volume');
    await waitFor(() => renderer.scene.orderedPanes().length > 1); await settle();
    const price = () => renderer.scene.panes.get('price');
    const study = () => renderer.scene.orderedPanes().find(pane => pane.kind !== 'price');
    const rect = () => renderer.cursorSurface.plot.getBoundingClientRect();
    const canvas = [...cell.host.querySelectorAll('canvas')].find(el => getComputedStyle(el).pointerEvents !== 'none');
    const buttons = () => [...cell.host.querySelectorAll('.vela-axis-btn')];
    const visibleButton = () => buttons().find(button => button.textContent === 'A' && getComputedStyle(button.parentElement).display !== 'none');
    const available = !!visibleButton();
    const edit = async (pane, id) => {
      const box = rect(); canvas.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2,
        clientX: box.right - 10, clientY: box.top + pane.bounds.top + pane.bounds.height * .55 }));
      const selector = '[data-vei-id="' + id + '"]'; await waitFor(() => document.querySelector(selector));
      const label = document.querySelector(selector).textContent;
      document.querySelector(selector).click(); await settle(); return label;
    };
    const timeBefore = chart.getVisibleRange();
    await edit(study(), 'auto');
    const studyManual = !!study().manualScale, mainUnaffected = !price().manualScale;
    await edit(price(), 'auto');
    const bothManual = !!price().manualScale && !!study().manualScale;
    const inactive = visibleButton()?.getAttribute('aria-pressed');
    const resetLabel = await edit(price(), 'reset-price-scale');
    const mainReset = !price().manualScale, studyRetained = !!study().manualScale;
    const active = visibleButton()?.getAttribute('aria-pressed');
    const timeAfter = chart.getVisibleRange();
    // Double-clicking a pane's own axis is the quick way back to automatic.
    const box = rect(); canvas.dispatchEvent(new MouseEvent('dblclick', { bubbles: true,
      clientX: box.right - 10, clientY: box.top + study().bounds.top + study().bounds.height * .5 })); await settle();
    const doubleClickReset = !study().manualScale;
    // The keyboard-accessible A button reflects the same state as the menu.
    visibleButton().focus(); visibleButton().click(); await settle(); const buttonManual = !!price().manualScale;
    visibleButton().click(); await settle(); const buttonAuto = !price().manualScale;
    volume.remove();
    return { available, studyManual, mainUnaffected, bothManual, inactive, resetLabel, mainReset, studyRetained,
      active, timeBefore, timeAfter, doubleClickReset, buttonManual, buttonAuto, errors };
  `, [1440, 900])
  for (const key of ['available', 'studyManual', 'mainUnaffected', 'bothManual', 'mainReset', 'studyRetained', 'doubleClickReset', 'buttonManual', 'buttonAuto'])
    assert.equal(result[key], true, key)
  assert.equal(result.inactive, 'false')
  assert.equal(result.active, 'true')
  assert.match(result.resetLabel, /重置价格轴/)
  assert.deepEqual(result.timeAfter, result.timeBefore)
  assert.deepEqual(result.errors, [])
})

test('price-axis auto mode responds to wheel zoom and period changes and survives a fresh controller', browserOptions, async () => {
  const result = await withCharts(`
    shell.style.cssText += ';position:fixed;top:0;left:0';
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    await controller.setLayout('1'); await settle();
    const cell = workspace.active, chart = cell.chart, renderer = WorkspaceRenderer.forHost(cell.host);
    const step = 3600000, start = Date.now() - 180 * step;
    const bars = Array.from({ length: 150 }, (_, i) => ({ time: start + i * step, open: 100, close: 101,
      high: i < 110 ? 700 : 106, low: i < 110 ? 10 : 98, volume: 20 }));
    await chart.setMarket({ data: bars }); chart.setVisibleRange({ from: bars[90].time, to: bars[149].time }); await settle();
    const priceRange = () => { const scale = renderer.scene.panes.get('price').scale; return { min: scale.min, max: scale.max }; };
    const before = priceRange(), timeBefore = chart.getVisibleRange();
    const canvas = [...cell.host.querySelectorAll('canvas')].find(el => getComputedStyle(el).pointerEvents !== 'none');
    const rect = renderer.cursorSurface.plot.getBoundingClientRect();
    canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -400,
      clientX: rect.left + renderer.coords.width - 5, clientY: rect.top + 80 }));
    await settle(); const after = priceRange(), timeAfter = chart.getVisibleRange();
    const request = chartApi.bars;
    chartApi.bars = async query => { const result = await request(query), center = query.timeframe === '4h' ? 1000 : 100;
      return { ...result, bars: result.bars.map(bar => ({ ...bar, open: center, close: center + 1, high: center + 10, low: center - 10 })) }; };
    // Supplying the symbol also exits the temporary data fixture, as live market selection does.
    await chart.setMarket({ symbol: cell.symbol, timeframe: '5' }); await chart.historyComplete(); await settle();
    const fiveMinutes = priceRange();
    const loaded = new Promise(resolve => { const off = chart.on('load:end', () => { off(); resolve(); }); });
    await controller.setPeriod('240'); await loaded; await chart.historyComplete(); await settle();
    const fourHours = priceRange();
    chart.renderer.set('scalePriceOnly', false); await settle();
    const saved = JSON.parse(JSON.stringify(controller.snapshot()));
    await controller.setLayout('4'); await settle();
    const pooled = workspace.cells().find(item => item.id === cell.id).chart;
    const pooling = { auto: pooled.renderer.get('autoScale'), onlyPrice: pooled.renderer.get('scalePriceOnly') };
    const reopenedHost = document.createElement('div'); reopenedHost.className = 'cw-chart';
    reopenedHost.style.cssText = 'width:1280px;height:700px'; shell.append(reopenedHost);
    const reopened = createWorkspaceChart({ host: shallowRef(reopenedHost), theme: ref('dark'),
      dirty() {}, refreshQuotes() {}, log() {}, onError: error => errors.push(String(error)) });
    let fresh;
    try {
      reopened.pause(); reopened.initialize(catalog); reopened.restore({ state: saved });
      await waitFor(() => reopened.workspace.value.active.chart.getVisibleRange()); await settle();
      const restored = reopened.workspace.value.active.chart;
      const view = WorkspaceRenderer.forHost(reopened.workspace.value.active.host);
      fresh = { auto: restored.renderer.get('autoScale'), onlyPrice: restored.renderer.get('scalePriceOnly'),
        range: { min: view.scene.panes.get('price').scale.min, max: view.scene.panes.get('price').scale.max } };
    } finally { reopened.dispose(); reopenedHost.remove(); chartApi.bars = request; }
    return { before, after, timeBefore, timeAfter, fiveMinutes, fourHours, pooling, fresh, errors };
  `, [1440, 900])
  assert.ok(result.timeAfter.to - result.timeAfter.from < (result.timeBefore.to - result.timeBefore.from) / 3)
  assert.ok(result.after.max - result.after.min < (result.before.max - result.before.min) / 20)
  assert.ok(result.fiveMinutes.min < 90 && result.fiveMinutes.max > 110)
  assert.ok(result.fourHours.min < 990 && result.fourHours.max > 1010)
  assert.deepEqual(result.pooling, { auto: true, onlyPrice: false })
  assert.equal(result.fresh.auto, true)
  assert.equal(result.fresh.onlyPrice, false)
  assert.deepEqual(result.fresh.range, result.fourHours)
  assert.deepEqual(result.errors, [])
})

test('manual price-axis stretching autosaves and survives period changes, layout pooling and reopening', browserOptions, async () => {
  const result = await withCharts(`
    shell.style.cssText += ';position:fixed;top:0;left:0';
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    await controller.setLayout('1'); await settle();
    const id = workspace.active.id, chart = workspace.active.chart;
    const native = () => WorkspaceRenderer.forHost(workspace.cells().find(cell => cell.id === id).host);
    const range = renderer => { const scale = renderer.scene.panes.get('price').manualScale;
      return scale ? { min: scale.min, max: scale.max } : null; };
    const renderer = native(), canvas = [...workspace.active.host.querySelectorAll('canvas')]
      .find(canvas => getComputedStyle(canvas).pointerEvents !== 'none');
    // Exercise the same axis gesture path as dragging the price labels.
    await new Promise(resolve => setTimeout(resolve, 350));
    const rect = renderer.cursorSurface.plot.getBoundingClientRect(), pane = renderer.scene.panes.get('price');
    const beforeDirty = dirtyCount;
    canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -70,
      clientX: rect.left + renderer.coords.width + 12, clientY: rect.top + pane.bounds.top + pane.bounds.height * .4 }));
    await waitFor(() => range(renderer)); await settle();
    const stretched = range(renderer), autosaved = dirtyCount > beforeDirty;
    const saved = JSON.parse(JSON.stringify(controller.snapshot()));
    const serialized = saved.charts.find(cell => cell.id === id).ext['opentrading.priceScale'];
    const switchPeriod = async value => {
      const loaded = new Promise(resolve => { const off = chart.on('load:end', () => { off(); resolve(); }); });
      await controller.setPeriod(value); await loaded; await chart.historyComplete(); await settle();
      return range(native());
    };
    const fourHours = await switchPeriod('240'), fiveMinutes = await switchPeriod('5');
    const beforeHistory = range(native());
    await chart.setMarket({ bars: 1500 }); await chart.historyComplete(); await settle();
    const history = range(native());
    await controller.setLayout('4'); await settle();
    const pooled = range(native()), independent = workspace.cells().filter(cell => cell.id !== id)
      .every(cell => range(WorkspaceRenderer.forHost(cell.host)) === null);
    workspace.cells().find(cell => cell.id === id).resetView(); await settle();
    const reset = range(native());
    controller.restore({ state: saved }); await settle();
    const restored = range(native());
    await controller.selectSymbol(catalog[1].id);
    await waitFor(() => workspace.active.chart.market.symbol.endsWith(catalog[1].id)); await settle();
    const differentSymbol = range(native());
    // A fresh controller has no live renderer state to borrow from.
    const reopenedHost = document.createElement('div'); reopenedHost.className = 'cw-chart';
    reopenedHost.style.cssText = 'width:1280px;height:800px'; shell.append(reopenedHost);
    const reopenedController = createWorkspaceChart({ host: shallowRef(reopenedHost), theme: ref('dark'),
      dirty() {}, refreshQuotes() {}, log() {}, onError: error => errors.push(String(error)) });
    let reopened, automatic;
    try {
      reopenedController.pause(); reopenedController.initialize(catalog); reopenedController.restore({ state: saved });
      await waitFor(() => reopenedController.workspace.value.active.chart.getVisibleRange()); await settle();
      const cell = reopenedController.workspace.value.active;
      reopened = range(WorkspaceRenderer.forHost(cell.host));
      cell.resetView(); await settle();
      const autoState = JSON.parse(JSON.stringify(reopenedController.snapshot()));
      const autoRange = autoState.charts.find(item => item.id === id).ext['opentrading.priceScale'];
      reopenedController.restore({ state: saved }); await settle();
      reopenedController.restore({ state: autoState }); await settle();
      automatic = { range: range(WorkspaceRenderer.forHost(cell.host)), saved: autoRange };
    } finally { reopenedController.dispose(); reopenedHost.remove(); }
    return { stretched, autosaved, serialized, fourHours, fiveMinutes, beforeHistory, history,
      pooled, independent, reset, restored, differentSymbol, reopened, automatic, errors };
  `, [1440, 900])
  assert.equal(result.autosaved, true, 'stretching the price axis must trigger autosave without a horizontal pan')
  assert.deepEqual(result.serialized.range, result.stretched)
  for (const key of ['fourHours', 'fiveMinutes', 'beforeHistory', 'history', 'pooled', 'restored', 'reopened'])
    assert.deepEqual(result[key], result.stretched, key)
  assert.equal(result.independent, true)
  assert.equal(result.reset, null)
  assert.equal(result.differentSymbol, null)
  assert.equal(result.automatic.range, null)
  assert.equal(result.automatic.saved.range, null)
  assert.deepEqual(result.errors, [])
})

test('hovered price levels show signed deviation from the latest price and follow live updates', browserOptions, async () => {
  const result = await withCharts(`
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    const cell = workspace.cells()[0], native = WorkspaceRenderer.forHost(cell.host);
    const canvas = [...cell.host.querySelectorAll('canvas')].find(canvas => getComputedStyle(canvas).pointerEvents !== 'none');
    const label = cell.host.querySelector('.cw-price-deviation');
    const rect = canvas.getBoundingClientRect(), x = rect.left + rect.width * .4;
    const yFor = price => {
      const samples = Array.from({ length: 201 }, (_, index) => rect.top + rect.height * index / 200)
        .filter(y => native.priceAtClient(x, y) !== undefined);
      let top = samples[0], bottom = samples.at(-1);
      for (let i = 0; i < 40; i++) {
        const middle = (top + bottom) / 2;
        if (native.priceAtClient(x, middle) > price) top = middle; else bottom = middle;
      }
      return (top + bottom) / 2;
    };
    let point;
    const hover = async (price, clientX = x) => {
      point = { clientX, clientY: yFor(price) };
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', ...point })); await settle();
      return { text: label.textContent, color: label.style.color, visible: label.style.display !== 'none' };
    };
    const up = await hover(111), down = await hover(100), zero = await hover(110);
    const empty = await hover(100, rect.right - 90);
    const independent = workspace.cells().slice(1).every(other => other.host.querySelector('.cw-price-deviation').style.display === 'none');
    const latest = { time: Date.now(), open: 112, high: 112, low: 112, close: 112, volume: 20 };
    native.updateBar(latest);
    const expectedTick = () => '−' + Math.abs((native.priceAtClient(point.clientX, point.clientY) - 112) / 112 * 100).toFixed(2) + '%';
    try { await waitFor(() => label.textContent === expectedTick()); }
    catch { throw Error(JSON.stringify({ up, down, zero, empty, text: label.textContent, display: label.style.display, expected: expectedTick(), point, errors })); }
    const tick = { text: label.textContent, expected: expectedTick(), changed: label.textContent !== empty.text };
    canvas.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' })); await settle();
    const left = label.style.display === 'none';
    cell.chart.addNativeIndicator('rsi'); await settle();
    canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: x, clientY: rect.bottom - 35 })); await settle();
    const study = label.style.display === 'none';
    await hover(100);
    const bounds = label.getBoundingClientRect(), plot = native.cursorSurface.plot.getBoundingClientRect();
    const inside = bounds.left >= plot.left && bounds.right <= plot.right && bounds.top >= plot.top && bounds.bottom <= plot.bottom;
    return { up, down, zero, empty, independent, tick, left, study, inside, errors };
  `)
  assert.equal(result.up.text, '+0.91%')
  assert.equal(result.down.text, '−9.09%')
  assert.equal(result.zero.text, '0.00%')
  assert.notEqual(result.up.color, result.down.color)
  assert.equal(result.up.visible && result.down.visible && result.empty.visible, true)
  assert.equal(result.empty.text, '−9.09%')
  assert.equal(result.independent, true)
  assert.equal(result.tick.text, result.tick.expected)
  assert.equal(result.tick.changed, true)
  assert.equal(result.left && result.study && result.inside, true)
  assert.deepEqual(result.errors, [])
})

test('each chart title switches its own supported periods and survives layout and locale changes', browserOptions, async () => {
  const result = await withCharts(`
    const ids = workspace.cells().map(cell => cell.id), initial = values();
    const visible = workspace.cells().every(cell => {
      const select = field(cell.id), rect = select.getBoundingClientRect(), bounds = cell.host.getBoundingClientRect();
      return select.options.length === 9 && rect.width > 0 && rect.height >= 24 && rect.right <= bounds.right;
    });
    choose(ids[1], '15'); await waitFor(() => values()[1] === '15'); await settle();
    const independent = values(), active = controller.activeCell.value, period = controller.backendPeriod.value;
    await controller.setPeriod('240'); await settle(); const fromToolbar = field(ids[1]).value;
    await controller.selectSymbol(catalog[1].id); await settle();
    const dailyOnly = [...field(ids[1]).options].map(option => option.value);
    workspace.cells()[1].setTimeframe('1D'); await settle(); const dailyAlias = field(ids[1]).value;
    await controller.setLayout('1'); await controller.setLayout('4'); await settle();
    const restored = { count: host.querySelectorAll('.cw-cell-timeframe').length,
      value: field(ids[1]).value, symbol: workspace.cells().find(cell => cell.id === ids[1]).symbol };
    i18n.global.locale.value = 'en'; await settle();
    const translated = field(ids[1]).options[0].textContent;
    workspace.setActiveCell(ids[1]); controller.setSync('timeframe', true); choose(ids[0], 'W'); await settle();
    return { initial, visible, independent, active, expectedActive: ids[1], period, fromToolbar,
      dailyOnly, dailyAlias, restored, translated,
      synchronized: values().every(value => value === 'W'), errors };
  `)
  assert.deepEqual(result.initial, ['60', '60', '60', '60'])
  assert.equal(result.visible, true)
  assert.deepEqual(result.independent, ['60', '15', '60', '60'])
  assert.equal(result.active, result.expectedActive)
  assert.equal(result.period, '15m')
  assert.equal(result.fromToolbar, '240')
  assert.deepEqual(result.dailyOnly, ['D', 'W', 'M'])
  assert.equal(result.dailyAlias, 'D')
  assert.deepEqual(result.restored, { count: 4, value: 'D', symbol: 'opentrading:index:SP500' })
  assert.equal(result.translated, en.day)
  assert.equal(result.synchronized, true)
  assert.deepEqual(result.errors, [])
})

test('four-chart zoom is independent by default and old layouts migrate while explicit sync persists', browserOptions, async () => {
  const result = await withCharts(`
    const initial = controller.sync.value.viewport;
    const legacy = controller.snapshot(); delete legacy.viewportSyncVersion; legacy.sync.viewport = true;
    controller.restore({ state: legacy }); await settle();
    const migrated = controller.sync.value.viewport;
    const spans = () => workspace.cells().map(cell => cell.chart.getVisibleRange());
    const before = spans(), canvas = [...workspace.cells()[0].host.querySelectorAll('canvas')]
      .find(canvas => getComputedStyle(canvas).pointerEvents !== 'none');
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -180,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
    await waitFor(() => JSON.stringify(spans()[0]) !== JSON.stringify(before[0])); await settle();
    const after = spans();
    controller.setSync('viewport', true); const saved = controller.snapshot();
    controller.setSync('viewport', false); controller.restore({ state: saved }); await settle();
    const restoredSync = controller.sync.value.viewport;
    const target = { from: before[0].from + 3600000, to: before[0].to - 3600000 };
    workspace.cells()[0].chart.setVisibleRange(target); await settle();
    const linked = spans();
    return { initial, migrated, zoomed: JSON.stringify(before[0]) !== JSON.stringify(after[0]),
      othersUnchanged: JSON.stringify(before.slice(1)) === JSON.stringify(after.slice(1)),
      restoredSync, followsWhenEnabled: linked.every(range => Math.abs(range.from-linked[0].from) < 2 && Math.abs(range.to-linked[0].to) < 2), errors };
  `)
  assert.equal(result.initial, false)
  assert.equal(result.migrated, false)
  assert.equal(result.zoomed, true)
  assert.equal(result.othersUnchanged, true)
  assert.equal(result.restoredSync, true)
  assert.equal(result.followsWhenEnabled, true)
  assert.deepEqual(result.errors, [])
})

test('measurement boxes show quiet delayed readouts and save editable border and fill colors', browserOptions, async () => {
  const result = await withCharts(`
    await controller.setLayout('1'); await settle();
    const cell = workspace.active, chart = cell.chart, drawings = chart.drawings;
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    const renderer = WorkspaceRenderer.forHost(cell.host);
    const picking = renderer.readFeature('opentrading.measurementHover');
    const range = chart.getVisibleRange(), span = range.to - range.from;
    const painted = { labels: [], fills: [], borders: [] };
    const proto = CanvasRenderingContext2D.prototype;
    const original = { fillText: proto.fillText, fillRect: proto.fillRect, strokeRect: proto.strokeRect };
    const colorContext = document.createElement('canvas').getContext('2d');
    colorContext.fillStyle = '#f5a62314'; const fill = colorContext.fillStyle;
    proto.fillText = function(text, ...args) {
      if (String(text).includes(' bars, ') || text === '-10.00 (-9.09%)') painted.labels.push(text);
      return original.fillText.call(this, text, ...args);
    };
    proto.fillRect = function(...args) {
      if (this.fillStyle === fill) painted.fills.push({ color: this.fillStyle, alpha: this.globalAlpha });
      return original.fillRect.apply(this, args);
    };
    proto.strokeRect = function(...args) {
      if (this.strokeStyle === '#3786ff') painted.borders.push(this.strokeStyle);
      return original.strokeRect.apply(this, args);
    };
    try {
      const drawing = drawings.add('datepricerange', { anchors: [
        { time: range.from + span * .15, price: 110 }, { time: range.from + span * .85, price: 100 },
      ], props: { showPrice: false, showDate: false } });
      const paths = drawing.schema().fields.map(field => field.path);
      drawings.openSettings(drawing.id); await settle();
      const tips = [...cell.host.querySelectorAll('.vela-dpop [data-tip]')].map(el => el.dataset.tip);
      for (const [tip, color] of [['Border color', '#3786ff'], ['Fill color', '#f5a623']]) {
        const trigger = cell.host.querySelector('[data-tip="' + tip + '"]');
        if (!trigger) throw Error('Missing measurement control: ' + tip + '; paths=' + paths + '; tips=' + tips);
        trigger.click(); await settle();
        const swatch = cell.host.querySelector('.cw-preset-colors [data-color="' + color + '"]');
        if (!swatch || cell.host.querySelector('input[type=color]')) throw Error('Missing preset color control: ' + tip);
        swatch.click(); await settle();
        const openTrigger = cell.host.querySelector('[data-tip="' + tip + '"]');
        if (!openTrigger) throw Error('Missing measurement control after color edit: ' + tip);
        openTrigger.click(); await settle();
      }
      const readStyle = () => drawings.all().find(item => item.id === drawing.id).style;
      const changed = readStyle();
      drawings.undo(); const undone = readStyle(); drawings.redo(); const redone = readStyle();
      const saved = drawings.toJSON(); drawings.fromJSON(saved); await settle();
      const restored = readStyle(); drawings.select([]); await settle();
      const canvas = [...cell.host.querySelectorAll('canvas')].find(el => getComputedStyle(el).pointerEvents !== 'none');
      const rect = canvas.getBoundingClientRect();
      let point;
      for (let y = rect.height / 2; y < rect.height - 20 && !point; y += 10)
        for (let x = rect.width / 2; x < rect.width - 40; x += 10)
          if (picking.at(x, y)?.id === drawing.id && picking.at(x + 20, y)?.id === drawing.id) { point = { x, y }; break; }
      if (!point) throw Error('Measurement hit area was not found');
      const hover = (offset = 0) => canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true,
        pointerType: 'mouse', clientX: rect.left + point.x + offset, clientY: rect.top + point.y }));
      const tooltip = cell.host.querySelector('.cw-measure-tooltip');
      hover(); const immediate = tooltip.hidden;
      await new Promise(resolve => setTimeout(resolve, 250)); hover(20);
      await new Promise(resolve => setTimeout(resolve, 350)); const moving = tooltip.hidden;
      await waitFor(() => !tooltip.hidden);
      const text = tooltip.textContent, style = getComputedStyle(tooltip), bounds = tooltip.getBoundingClientRect();
      const quiet = style.fontSize === '12px' && style.pointerEvents === 'none' && bounds.height < 60;
      const contained = bounds.left >= rect.left && bounds.right <= rect.right && bounds.top >= rect.top && bounds.bottom <= rect.bottom;
      canvas.parentElement.dispatchEvent(new PointerEvent('pointerleave')); const left = tooltip.hidden;
      hover(); canvas.parentElement.dispatchEvent(new PointerEvent('pointerleave'));
      await new Promise(resolve => setTimeout(resolve, 650)); const cancelled = tooltip.hidden;
      hover(); await waitFor(() => !tooltip.hidden);
      canvas.parentElement.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); const pressed = tooltip.hidden;
      return { paths, tips, changed, undone, redone, restored, immediate, moving, text, quiet, contained, left, cancelled, pressed, painted, errors };
    } finally { Object.assign(proto, original); }
  `)
  assert.deepEqual(result.paths, ['style.lineColor', 'style.lineWidth', 'style.lineStyle', 'style.fillColor',
    'midline.enabled', 'midline.color', 'midline.width', 'midline.lineStyle'])
  assert.ok(result.tips.includes('Border color') && result.tips.includes('Fill color'))
  assert.ok(!result.tips.some(tip => ['Show price', 'Show date', 'Text color', 'Text size'].includes(tip)))
  assert.equal(result.changed.lineColor, '#3786ff')
  assert.equal(result.changed.fillColor, '#f5a62314')
  assert.equal(result.undone.fillColor, '#78787814')
  assert.deepEqual(result.redone, result.changed)
  assert.deepEqual(result.restored, result.changed)
  for (const key of ['immediate', 'moving', 'quiet', 'contained', 'left', 'cancelled', 'pressed']) assert.equal(result[key], true, key)
  assert.match(result.text, /-10\.00 \(-9\.09%\)\n\d+ 根 K 线 · /)
  assert.deepEqual(result.painted.labels, [])
  assert.ok(result.painted.fills.length > 0 && result.painted.borders.length > 0)
  assert.deepEqual(result.errors, [])
})
