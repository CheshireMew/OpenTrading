import test from 'node:test'
import assert from 'node:assert/strict'
import { browserSession } from './helpers/browserSession.mjs'

test('four-hour switches stay responsive with crowded account sell labels and EMA', {
  timeout: 30_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async t => {
  const browser = await browserSession(), page = await browser.page(await browser.context())
  t.after(async () => { await page.close(); await browser.close() })
  const result = await page.evaluate(`
    const { ref } = await import('/test/helpers/vuePage.ts');
    const { chartApi } = await import('/src/modules/chartWorkspace/api.ts');
    const { OpenTradingProvider } = await import('/src/modules/chartWorkspace/provider.ts');
    const { createWorkspaceChart } = await import('/src/modules/chartWorkspace/workspaceChart.ts');
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    await import('/src/style.css');
    const info = {id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',
      currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:['5m','4h'],metadata:{mintick:.01}};
    chartApi.symbols = async () => [info];
    chartApi.bars = async query => {
      const step = query.timeframe === '4h' ? 14400000 : 300000;
      const last = Math.floor(query.end / step) * step, first = query.start ?? last - (query.limit - 1) * step;
      return {symbol:info,timeframe:query.timeframe,bars:Array.from({length:Math.min(query.limit,Math.floor((last-first)/step)+1)},(_,i)=>({
        time:first+i*step,closeTime:first+(i+1)*step,open:100,high:112,low:98,close:101,volume:20,closed:first+(i+1)*step<=Date.now()}))};
    };
    chartApi.cachedBars = () => undefined;
    OpenTradingProvider.prototype.subscribe = () => () => {};
    const host = document.createElement('div');host.style.cssText='width:1200px;height:700px';document.body.append(host);
    const errors = [], control = createWorkspaceChart({host:ref(host),theme:ref('dark'),dirty(){},log(){},refreshQuotes(){},onError:e=>errors.push(String(e))});
    try {
      control.initialize([info]);const cell=control.workspace.value.active,chart=cell.chart;
      await chart.ready();await chart.historyComplete();
      control.workspace.value.context().addNativeIndicator('ema');
      const renderer=WorkspaceRenderer.forHost(cell.host),time=Math.floor(Date.now()/14400000)*14400000-14400000;
      renderer.setAccountTrades([60000,7260000].map((offset,index)=>({id:String(index),tradeId:String(index),orderId:String(index),
        market:'spot',symbol:'BTCUSDT',time:time+offset,price:111,quantity:.01,side:'SELL',positionSide:'BOTH',settlementAsset:'USDT'})));
      renderer.restorePriceScale({min:98,max:112.1});
      const began=performance.now();await control.setPeriod('240');await chart.historyComplete();renderer.frameRecentCandles();
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      await new Promise(resolve=>setTimeout(resolve,25));
      return {period:cell.timeframe,bars:renderer.priceBars.length,markers:Number(cell.host.querySelector('canvas[data-account-trades]').dataset.markerCount),
        loading:!!cell.host.querySelector('.vela-loading'),ema:chart.indicators().some(i=>i.nativeType==='ema'),ms:Math.round(performance.now()-began),errors};
    } finally {control.dispose();host.remove()}
  `)
  assert.equal(result.period, '240')
  assert.ok(result.bars >= 1000)
  assert.equal(result.markers, 2)
  assert.equal(result.loading, false)
  assert.equal(result.ema, true)
  assert.deepEqual(result.errors, [])
  console.log('Four-hour switch with account sell labels and EMA:', JSON.stringify(result))
})

test('live candles retain right padding through saved layouts and multi-chart changes', {
  timeout: 45_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async t => {
  const browser = await browserSession(), page = await browser.page(await browser.context())
  t.after(async () => { await page.close(); await browser.close() })
  const result = await page.evaluate(`
    const { ref } = await import('/test/helpers/vuePage.ts');
    const { chartApi } = await import('/src/modules/chartWorkspace/api.ts');
    const { createWorkspaceChart } = await import('/src/modules/chartWorkspace/workspaceChart.ts');
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    const { OpenTradingProvider, fromVela, timeframes } = await import('/src/modules/chartWorkspace/provider.ts');
    await import('/src/style.css');
    const catalog = [{ id:'binance:spot:BTCUSDT', symbol:'BTCUSDT', name:'BTC/USDT', exchange:'binance', market:'spot',
      currency:'USDT', timezone:'Etc/UTC', session:'24x7', timeframes:['5m','15m'], metadata:{mintick:.01} }];
    const feeds = new Map(), errors = [], feedKey = (symbol,timeframe) => fromVela(symbol)+':'+(timeframes[timeframe]??timeframe);
    const candle = (time,step=300000) => ({time,closeTime:time+step,open:100,high:102,low:99,close:101,volume:20,closed:time+step<=Date.now()});
    chartApi.symbols = async () => catalog;
    chartApi.bars = async query => {
      const step = query.timeframe === '15m' ? 900000 : 300000, end = Math.floor((query.end ?? Date.now()) / step) * step;
      const first = query.start ?? end - (query.limit - 1) * step;
      return {symbol:catalog[0],bars:Array.from({length:Math.min(query.limit,Math.floor((end-first)/step)+1)},(_,i)=>candle(first+i*step,step))};
    };
    OpenTradingProvider.prototype.subscribe = (symbol,timeframe,onBar) => {
      const key = feedKey(symbol,timeframe);
      if (!feeds.has(key)) feeds.set(key,new Set());
      feeds.get(key).add(onBar);
      return () => feeds.get(key).delete(onBar);
    };
    const host = document.createElement('div'); host.style.cssText='width:1200px;height:700px'; document.body.append(host);
    const control = createWorkspaceChart({host:ref(host),theme:ref('dark'),dirty(){},log(){},refreshQuotes(){},onError:error=>errors.push(String(error))});
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const native = cell => WorkspaceRenderer.forHost(cell.host);
    const read = cell => { const r=native(cell),last=r.priceBars.at(-1),viewport=r.coords.getViewport(); return {
      range:r.viewportRange(),spacing:viewport.barSpacing,offset:viewport.rightOffset,margin:r.coords.width-r.coords.timeToX(last.time)}; };
    const stream = async (cell,count) => {
      const last=native(cell).priceBars.at(-1).time,step=timeframes[cell.timeframe]==='15m'?900000:300000;
      const callbacks=feeds.get(feedKey(cell.symbol,cell.timeframe));
      if(!callbacks?.size)throw Error('Missing live subscription');
      for(let i=1;i<=count;i++)for(const callback of callbacks)callback(candle(last+i*step,step));
      await settle(); return read(cell);
    };
    try {
      control.initialize(catalog); const workspace=control.workspace.value,first=workspace.active;
      await first.chart.ready();await first.chart.historyComplete();await settle();
      const initial=read(first),saved=control.snapshot();control.restore({state:saved});await settle();const restored=read(first);
      const live=await stream(first,24);
      control.restore({state:saved});await settle();const reopened=read(first);
      const legacyState=JSON.parse(JSON.stringify(saved));
      for(const cell of legacyState.charts){const viewport=cell.ext?.['opentrading.viewport'];if(viewport){delete viewport.followLatest;delete viewport.viewport}}
      control.restore({state:legacyState});await settle();const legacyReopened=read(first);
      await control.setLayout('2h');const second=workspace.cells()[1];await second.chart.ready();await second.chart.historyComplete();
      workspace.setActiveCell(second.id);await control.setPeriod('15');await second.chart.historyComplete();await settle();
      const dual=[await stream(first,12),await stream(second,12)];
      await control.setLayout('4');await Promise.all(workspace.cells().map(cell=>cell.chart.ready()));await settle();
      const multi=workspace.cells().map(read);
      const cell=workspace.cells()[0],r=native(cell);r.restoreViewport(cell.chart.getVisibleRange());await settle();const legacy=read(cell);
      const bars=r.priceBars;cell.chart.setVisibleRange({from:bars.at(-90).time,to:bars.at(-30).time});await settle();
      const historical=read(cell),historyState=control.snapshot();control.restore({state:historyState});await settle();
      const historicalRestored=read(cell);
      return {initial,restored,live,reopened,legacyReopened,dual,multi,legacy,historical,historicalRestored,errors};
    } finally {control.dispose();host.remove()}
  `)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.restored.range, result.initial.range)
  assert.equal(result.restored.spacing, result.initial.spacing)
  assert.equal(result.reopened.spacing,result.live.spacing,'reopening a live view retains its zoom')
  assert.deepEqual(result.reopened.range,result.live.range,'reopening follows the newly arrived candles')
  for (const view of [result.initial,result.restored,result.live,result.reopened,result.legacyReopened,...result.dual,...result.multi,result.legacy]) {
    assert.ok(Math.abs(view.offset-6)<1e-6, JSON.stringify(view))
    assert.ok(view.margin>=view.spacing*5.9, 'the complete newest candle must stay inside the plot with right padding')
  }
  assert.ok(result.live.range.to>result.restored.range.to, 'new candles advance the view after more bars than the initial padding')
  assert.ok(result.historical.offset<0)
  assert.deepEqual(result.historicalRestored.range,result.historical.range,'restoring a historical view must not jump to live candles')
  assert.equal(result.historicalRestored.spacing,result.historical.spacing)
})

test('market switches and replay paint promptly while full history continues loading', {
  timeout: 60_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async t => {
  const browser = await browserSession()
  const page = await browser.page(await browser.context())
  t.after(async () => { await page.close(); await browser.close() })
  const result = await page.evaluate(`
    const { ref } = await import('/test/helpers/vuePage.ts');
    const { chartApi } = await import('/src/modules/chartWorkspace/api.ts');
    const { createWorkspaceChart } = await import('/src/modules/chartWorkspace/workspaceChart.ts');
    const { OpenTradingProvider } = await import('/src/modules/chartWorkspace/provider.ts');
    const { periodStart, periodEnd, periodDuration } = await import('/src/modules/chartWorkspace/replayModel.ts');
    const { createBarRequests } = await import('/src/modules/chartWorkspace/barRequests.ts');
    await import('/src/style.css');
    const catalog = ['BTC', 'ETH'].map(base => ({ id: 'binance:spot:' + base + 'USDT', symbol: base + 'USDT', name: base + '/USDT',
      exchange: 'binance', market: 'spot', currency: 'USDT', timezone: 'Etc/UTC', session: '24x7',
      timeframes: ['1m','5m','15m','30m','1h','4h','1d','1w','1M'], metadata: { mintick: .01, pricescale: 100, minmove: 1 } }));
    const requests = [], errors = []; let failHistory = false;
    const respond = async (query, signal, replay) => {
      const started = performance.now(); requests.push({ ...query, replay, started });
      await new Promise((resolve, reject) => { const timer = setTimeout(resolve, 40 + query.limit * .25);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')) }, { once: true }); });
      // Daily history still paints a 200-bar preview before its older page.
      if (failHistory && !replay && query.timeframe === '1d' && query.limit > 200) throw new Error('background history unavailable');
      const end = query.end ?? Date.now(), step = query.timeframe === '1M' ? 30 * 86400000 : periodDuration(query.timeframe);
      const last = periodStart(end - (replay ? 1 : 0), query.timeframe);
      const start = query.start ?? last - (query.limit - 1) * step;
      return { symbol: catalog.find(s => s.id === query.symbol), bars: Array.from({ length: Math.max(0, Math.min(query.limit, Math.floor((end - start) / step) + (replay ? 0 : 1))) }, (_, i) => {
        const time = start + i * step; return { time, closeTime: periodEnd(time, query.timeframe), open: 100, high: 102, low: 99, close: 101, volume: step / 60000, closed: replay || time + step <= Date.now() };
      }) };
    };
    const marketBars = createBarRequests((query, signal) => respond(query, signal, false));
    const replayBars = createBarRequests((query, signal) => respond(query, signal, true), { historical: true });
    chartApi.bars = marketBars.load; chartApi.cachedBars = marketBars.peek;
    chartApi.replayBars = replayBars.load;
    OpenTradingProvider.prototype.subscribe = () => () => {};
    const host = document.createElement('div'); host.style.cssText = 'width:1000px;height:600px'; document.body.append(host);
    const control = createWorkspaceChart({ host: ref(host), theme: ref('dark'), dirty() {}, log() {}, refreshQuotes() {}, onError: error => errors.push(String(error)) });
    control.initialize(catalog); const chart = control.workspace.value.active.chart;
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const waitFor = async check => { const deadline = performance.now() + 10000;
      while (!check()) { if (performance.now() > deadline) throw new Error('Loading timed out: ' + JSON.stringify({errors, requests})); await frame(); } };
    await chart.ready(); await chart.historyComplete();
    const metrics = {};
    const measure = async (name, action) => {
      const began = performance.now(), before = requests.length;
      await action(); await waitFor(() => !!chart.getVisibleRange()); await frame();
      metrics[name] = { paintMs: Math.round(performance.now() - began), requests: requests.length - before };
      await chart.historyComplete();
      metrics[name].completeMs = Math.round(performance.now() - began);
    };
    try {
      await measure('coldPeriod', () => control.setPeriod('15'));
      await measure('warmPeriod', () => control.setPeriod('60'));
      await measure('coldSymbol', () => control.selectSymbol(catalog[1].id));
      await measure('warmSymbol', () => control.selectSymbol(catalog[0].id));
      control.preloadPeriod('5');
      await waitFor(() => requests.some(query => query.timeframe === '5m'));
      await new Promise(resolve => setTimeout(resolve, 120));
      await measure('preloadedPeriod', () => control.setPeriod('5'));
      await control.setPeriod('60'); await chart.historyComplete();
      let historyReason;
      const offHistory = chart.on('history:complete', event => { historyReason = event.reason });
      failHistory = true; await control.setPeriod('D');
      await waitFor(() => chart.market.timeframe === 'D' && historyReason === 'aborted');
      const failedPreviewRetained = !!chart.getVisibleRange();
      failHistory = false; offHistory();
      await control.setPeriod('60'); await chart.historyComplete();
      const old = control.setPeriod('240');
      await control.setPeriod('15'); await old; await chart.historyComplete();
      const latestSelectionWon = chart.market.timeframe === '15';
      await control.setPeriod('60'); await chart.historyComplete();
      const replayAt = periodStart(Date.now() - 86400000 * 30, '1d') + 8 * 3600000;
      await measure('replayStart', () => control.replay.start(replayAt));
      for (let i = 0; i < 10; i++) await control.replay.step();
      const clock = control.replay.now.value;
      await measure('replayDay', () => control.replay.setTimeframe('D'));
      await measure('replayHour', () => control.replay.setTimeframe('60'));
      return { metrics, failedPreviewRetained, latestSelectionWon, replayClockPreserved: control.replay.now.value === clock,
        knownHistoryOnly: control.replay.visibleBars.every(bar => bar.time < clock), errors };
    } finally { control.dispose() }
  `)
  console.log('Chart loading latency with 40ms round trips and 0.25ms/candle:', JSON.stringify(result))
  assert.deepEqual(result.errors, [])
  assert.equal(result.replayClockPreserved, true)
  assert.equal(result.knownHistoryOnly, true)
  assert.equal(result.failedPreviewRetained, true)
  assert.equal(result.latestSelectionWon, true)
  for (const metric of [result.metrics.coldPeriod, result.metrics.coldSymbol]) {
    assert.equal(metric.requests, 1, 'continuous intraday charts load the full first page in one request')
  }
  assert.ok(result.metrics.warmPeriod.paintMs < result.metrics.warmPeriod.completeMs)
  assert.ok(result.metrics.replayStart.paintMs < result.metrics.replayStart.completeMs)
})

test('native charts keep streamed BTC and QQQB snapshots across repeated symbol switches', {
  timeout: 60_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async t => {
  const browser = await browserSession(), page = await browser.page(await browser.context())
  t.after(async () => { await page.close(); await browser.close() })
  const result = await page.evaluate(`
    const { ref } = await import('/test/helpers/vuePage.ts');
    const { chartApi } = await import('/src/modules/chartWorkspace/api.ts');
    const { createWorkspaceChart } = await import('/src/modules/chartWorkspace/workspaceChart.ts');
    const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
    await import('/src/style.css');
    // This test compares updates to the same forming candle. Both transports
    // must use one clock even if the real test crosses a five-minute boundary.
    const observedAt = Date.now(); Date.now = () => observedAt;
    const catalog = ['BTC', 'QQQB'].map(base => ({ id: 'binance:spot:' + base + 'USDT', symbol: base + 'USDT', name: base + '/USDT',
      exchange: 'binance', market: 'spot', currency: 'USDT', timezone: 'Etc/UTC', session: '24x7',
      timeframes: ['5m'], metadata: { mintick: .01, pricescale: 100, minmove: 1 } }));
    const now = Math.floor(Date.now() / 300000) * 300000, wires = [], requests = [], errors = [];
    const candle = (symbol, time, close) => { const base = symbol.includes('BTC') ? 60000 : 660; return {
      time, closeTime: time + 300000, open: base, high: base + 10, low: base - 10, close: close ?? base + 1,
      volume: 10, closed: time < now }; };
    const NativeSocket = window.WebSocket;
    class FeedSocket {
      static OPEN = 1; readyState = 0; sent = []; sequences = new Map();
      constructor(url, protocols) {
        if (!String(url).endsWith('/api/v1/chart-workspace/stream')) return new NativeSocket(url, protocols);
        wires.push(this); queueMicrotask(() => { this.readyState = 1; this.onopen?.() });
      }
      send(value) { this.sent.push(JSON.parse(value)); }
      close() { this.readyState = 3; this.onclose?.(); }
      emit(symbol, close) { const channel = this.sent.findLast(value => value.type === 'subscribe' && value.symbol === symbol);
        if (!channel) throw Error('Market has no subscription: ' + symbol);
        const sequence = (this.sequences.get(channel.generation) ?? 0) + 1; this.sequences.set(channel.generation, sequence);
        this.onmessage({data: JSON.stringify({...channel, type: 'bar', sequence, live: true, observed_at: Date.now(), bar: candle(symbol, now, close)})}); }
    }
    window.WebSocket = FeedSocket;
    chartApi.bars = async (query, signal) => {
      requests.push({...query});
      await new Promise((resolve, reject) => { const timer = setTimeout(resolve, query.limit > 200 && query.start === undefined ? 220 : 30);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted','AbortError')) }, {once:true}); });
      const symbol = catalog.find(value => value.id === query.symbol), last = Math.floor(query.end / 300000) * 300000;
      const first = query.start ?? last - (query.limit - 1) * 300000;
      return {symbol, bars: Array.from({length: Math.min(query.limit, Math.floor((query.end - first) / 300000) + 1)}, (_, i) => candle(symbol.id, first + i * 300000))};
    };
    chartApi.cachedBars = () => undefined;
    const host = document.createElement('div'); host.style.cssText = 'width:1000px;height:600px'; document.body.append(host);
    const control = createWorkspaceChart({host:ref(host),theme:ref('dark'),dirty(){},log(){},refreshQuotes(){},onError:error=>errors.push(String(error))});
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const wait = async check => {const deadline=performance.now()+8000;while(!check()){if(performance.now()>deadline)throw Error('Switch timed out: '+JSON.stringify({requests,errors}));await settle();}};
    try {
      control.initialize(catalog); const cell=control.workspace.value.active, chart=cell.chart, renderer=WorkspaceRenderer.forHost(cell.host);
      await chart.ready(); await wait(()=>wires[0]?.sent.some(value=>value.type==='subscribe'));
      wires[0].emit(catalog[0].id,60005); await settle();
      const firstPaintHistory=control.historyText.value;
      await chart.historyComplete(); await settle();
      const afterHistory=renderer.priceBars.at(-1).close;
      await control.selectSymbol(catalog[1].id); await wait(()=>chart.market.symbol.endsWith('QQQBUSDT') && renderer.priceBars.at(-1)?.close===661);
      await wait(()=>wires.at(-1).sent.some(value=>value.type==='subscribe' && value.symbol===catalog[1].id));
      wires.at(-1).emit(catalog[1].id,665); await chart.historyComplete(); await settle();
      const firstFrames=[],metrics=[];const off=chart.on('load:end',()=>firstFrames.push({symbol:chart.market.symbol,last:renderer.priceBars.at(-1)?.close,count:renderer.priceBars.length}));
      for (let i=0;i<4;i++) {
        const index=i%2, expected=index===0?60005:665, began=performance.now(), before=requests.length;
        await control.selectSymbol(catalog[index].id);
        await wait(()=>firstFrames.length>i); metrics.push({paintMs:Math.round(performance.now()-began),requests:requests.length-before});
        // The first frame retains the previous stream snapshot while its HTTP tail refreshes.
        if (firstFrames[i].last!==expected) throw Error('Stale first frame: '+JSON.stringify(firstFrames[i]));
        wires.at(-1).emit(catalog[index].id,expected);await settle();
        await chart.historyComplete(); await settle();
        if (renderer.priceBars.at(-1).close!==expected) throw Error('Late HTTP response rewound the streamed candle');
      }
      off();
      return {afterHistory,firstPaintHistory,firstFrames,metrics,wireCount:wires.length,
        fullRequests:requests.filter(value=>value.start===undefined).length,tailRequests:requests.filter(value=>value.start!==undefined).length,errors};
    } finally { control.dispose(); window.WebSocket=NativeSocket; }
  `)
  console.log('Repeated BTC/QQQB switching:', JSON.stringify(result))
  assert.deepEqual(result.errors, [])
  assert.equal(result.afterHistory, 60005, 'background history must preserve an already streamed forming candle')
  assert.match(result.firstPaintHistory, /1,?000/, 'the loaded count must update on first paint')
  assert.equal(result.firstFrames.length, 4)
  assert.ok(result.firstFrames.every(frame => frame.count === 1000))
  assert.equal(result.wireCount, 1)
  assert.equal(result.fullRequests, 2, 'only the first visit to each symbol should download a full page')
  assert.ok(result.tailRequests >= 4)
})
