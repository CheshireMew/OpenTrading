import test from 'node:test'
import assert from 'node:assert/strict'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

test('the shared symbol dialog completes its catalog when opened and selects a newly discovered listing', {
  timeout: 30_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  const browser = await browserSession(), page = await browser.page(await browser.context())
  try {
    const result = await page.evaluate(`
      const {createApp,ref,h,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      await import('/src/style.css');
      const {marketCatalogApi}=await import('/src/modules/market/api.ts');
      const item=base=>({symbol:base+'/USDT',name:base+'/USDT',asset_class:'crypto',market:'CRYPTO',exchange:'BINANCE',currency:'USDT',aliases:[base]});
      const catalog=[item('BTC'),...Array.from({length:90},(_,i)=>item('BNBHolder'+i)),item('BNB'),
        {...item('BNB'),symbol:'BNB/BTC',name:'BNB/BTC',currency:'BTC'}];
      const calls=[];marketCatalogApi.getSymbols=async wait=>{calls.push(wait);return wait?[...catalog,item('QQQB')]:catalog};
      const component=(await import('/src/components/SymbolSearchBox.vue')).default, selected=ref('BTC');
      const app=createApp({setup:()=>()=>h(component,{modelValue:selected.value,cryptoQuote:'USDT',outputMode:'base','onUpdate:modelValue':value=>selected.value=value})}).use(i18n);app.mount('#app');
      const wait=async check=>{const end=performance.now()+4000;while(!check()){if(performance.now()>end)throw Error('Symbol selection did not settle');await new Promise(r=>setTimeout(r,20))}await nextTick()};
      await wait(()=>calls.length===1);document.querySelector('.symbol-trigger').click();
      await wait(()=>calls.includes(true));
      const search=document.querySelector('input[type=search]');
      const enter=async text=>{search.value=text;search.dispatchEvent(new Event('input',{bubbles:true}));await nextTick()};
      await enter('QQQB');await wait(()=>[...document.querySelectorAll('.symbol-result')].some(row=>row.textContent.includes('QQQB')));
      search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}));await nextTick();
      const keptComposition=selected.value==='BTC'&&!!document.querySelector('[role=dialog]');
      await enter('bnb');const rankedFirst=document.querySelector('.symbol-result-symbol').textContent,resultCount=document.querySelectorAll('.symbol-result').length;
      await enter('bnb-usdt');const pairFirst=document.querySelector('.symbol-result-symbol').textContent;
      await enter('QQQB');
      search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await nextTick();
      const result={calls,selected:selected.value,closed:!document.querySelector('[role=dialog]'),title:i18n.global.t('nav.compare'),label:i18n.global.t('compare.symbolB'),rankedFirst,resultCount,pairFirst,keptComposition};app.unmount();return result;
    `)
    assert.deepEqual(result, { calls: [false, true], selected: 'QQQB', closed: true, title: '资产对比', label: '资产 B', rankedFirst: 'BNB/USDT', resultCount: 80, pairFirst: 'BNB/USDT', keptComposition: true })
  } finally { await page.close(); await browser.close() }
})

test('the picker handles seeded input, composition, fresh searches, stale responses and retry without losing local matches', {
  timeout: 30_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  const browser = await browserSession(), page = await browser.page(await browser.context())
  try {
    const result = await page.evaluate(`
      const {createApp,ref,h,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='en';
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const Picker=(await import('/src/components/chartWorkspace/WorkspaceSymbolPicker.vue')).default;
      const item=(symbol,market='stock')=>({id:'yahoo:'+market+':'+symbol,symbol,name:symbol,market,exchange:'NASDAQ',currency:'USD',timeframes:['1d'],metadata:{}});
      const local=item('LOCAL'),old=item('OLD'),fresh=item('FRESH'),recovered=item('RECOVERED');
      const open=ref(true),seed=ref('LOCAL'),selected=[],discovered=[],calls=[],pending=new Map();let failures=0,localReads=0;
      chartApi.searchSymbols=(query,signal)=>{calls.push(query);if(query==='LOCAL')return ++localReads===1?Promise.resolve([]):Promise.reject(Error('remote outage'));
        if(query==='FAIL')return ++failures===1?Promise.reject(Error('temporary outage')):Promise.resolve([recovered]);
        return new Promise(resolve=>pending.set(query,{resolve,signal}))};
      const app=createApp({setup:()=>()=>h(Picker,{modelValue:open.value,initialQuery:seed.value,symbols:[local],title:'switchSymbol',
        'onUpdate:modelValue':value=>open.value=value,onSelect:id=>selected.push(id),onDiscovered:items=>discovered.push(...items.map(item=>item.id))})}).use(i18n);app.mount('#app');
      const wait=async check=>{const end=performance.now()+5000;while(!check()){if(performance.now()>end)throw Error('Picker state did not settle: '+calls);await new Promise(r=>setTimeout(r,15))}await nextTick()};
      const field=()=>document.querySelector('.symbol-picker input');
      const enter=async text=>{field().value=text;field().dispatchEvent(new Event('input',{bubbles:true}));await nextTick()};
      const key=async composing=>{field().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:composing,bubbles:true,cancelable:true}));await nextTick()};
      const names=()=>[...document.querySelectorAll('.symbol-results>button strong')].map(node=>node.textContent);
      try{
        await wait(()=>calls.includes('LOCAL'));const seeded=field().value==='LOCAL'&&names()[0]==='LOCAL';
        await key(true);const keptComposition=!selected.length&&open.value;
        await key(false);const selectedLocal=selected[0]===local.id&&!open.value;
        seed.value=undefined;open.value=true;await nextTick();
        [...document.querySelectorAll('.symbol-filters button')].find(node=>node.textContent==='ETF').click();await nextTick();
        open.value=false;await nextTick();open.value=true;await nextTick();
        const rememberedFilter=field().value===''&&document.querySelector('.symbol-filters .is-active').textContent==='ETF';
        [...document.querySelectorAll('.symbol-filters button')].find(node=>node.textContent==='All').click();await nextTick();
        await enter('OLD');await wait(()=>pending.has('OLD'));
        await enter('FRESH');await wait(()=>pending.has('FRESH'));
        const cancelled=pending.get('OLD').signal.aborted;
        pending.get('FRESH').resolve([fresh]);await wait(()=>names().includes('FRESH'));
        pending.get('OLD').resolve([old]);await nextTick();await new Promise(resolve=>setTimeout(resolve,20));
        const ignoredStale=!names().includes('OLD')&&!discovered.includes(old.id);
        await enter('FAIL');await wait(()=>document.querySelector('[role=alert] button'));
        const error=!document.querySelector('[role=status]');document.querySelector('[role=alert] button').click();
        await wait(()=>names().includes('RECOVERED'));const retried=failures===2&&!document.querySelector('[role=alert]');
        await enter('LOCAL');await wait(()=>!document.querySelector('[role=status]'));
        const keptLocal=names()[0]==='LOCAL'&&!!document.querySelector('[role=alert]');
        open.value=false;await nextTick();const cleaned=!document.querySelector('[role=dialog]');
        return {seeded,keptComposition,selectedLocal,rememberedFilter,cancelled,ignoredStale,error,retried,keptLocal,cleaned};
      }finally{app.unmount()}
    `)
    assert.ok(Object.values(result).every(value => value === true), JSON.stringify(result))
  } finally { await page.close(); await browser.close() }
})

test('the shared picker keeps class filters, disabled assets and multiple selections consistent', {
  timeout: 30_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  const browser = await browserSession(), page = await browser.page(await browser.context())
  try {
    const result = await page.evaluate(`
      const {createApp,ref,h,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      const {marketCatalogApi}=await import('/src/modules/market/api.ts');
      const item=(symbol,asset_class,name=symbol)=>({symbol,name,asset_class,market:asset_class,currency:'USD',aliases:[]});
      marketCatalogApi.getSymbols=async()=>[item('USDT','cash'),item('BNB/USDT','crypto'),item('US_DXY','index','美元指数')];
      const Picker=(await import('/src/components/SymbolSearchBox.vue')).default,selected=ref(['BNB/USDT']);
      const app=createApp({setup:()=>()=>h(Picker,{modelValue:selected.value,multiple:true,allowedClasses:['crypto','index'],
        'onUpdate:modelValue':value=>selected.value=value})}).use(i18n);app.mount('#app');
      const wait=async check=>{const end=performance.now()+4000;while(!check()){if(performance.now()>end)throw Error('Shared picker did not settle');await new Promise(r=>setTimeout(r,15))}await nextTick()};
      try{
        await nextTick();document.querySelector('.symbol-trigger').click();await wait(()=>document.querySelectorAll('.symbol-result').length===3);
        const input=document.querySelector('.symbol-search-field input');
        const enter=async value=>{input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));await nextTick()};
        const key=async()=>{input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await nextTick()};
        await enter('USDT');const disabled=[...document.querySelectorAll('.symbol-result')].find(row=>row.textContent.includes('USDT')&&row.disabled);
        const disabledPresent=!!disabled;disabled?.click();await nextTick();const noDisabledSelection=selected.value.length===1;
        [...document.querySelectorAll('.app-segment-button')].find(node=>node.textContent==='指数').click();await nextTick();
        await enter('美元');const filtered=document.querySelectorAll('.symbol-result').length===1;
        await key();const added=selected.value.includes('US_DXY')&&!!document.querySelector('[role=dialog]');
        await key();const toggled=!selected.value.includes('US_DXY')&&selected.value.includes('BNB/USDT');
        document.querySelector('.symbol-search-field>button').click();await nextTick();const cleared=input.value==='';
        await enter('NOT_A_LISTED_SYMBOL');await key();const empty=!document.querySelector('.symbol-result')&&selected.value.length===1;
        return {disabledPresent,noDisabledSelection,filtered,added,toggled,cleared,empty};
      }finally{app.unmount()}
    `)
    assert.ok(Object.values(result).every(value => value === true), JSON.stringify(result))
  } finally { await page.close(); await browser.close() }
})

test('the watchlist picker ranks exact assets before limiting, merges remote matches and respects market filters', {
  timeout: 30_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  const browser = await browserSession(), page = await browser.page(await browser.context())
  try {
    const result = await page.evaluate(`
      const {createApp,ref,h,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='en';
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const component=(await import('/src/components/chartWorkspace/WorkspaceSymbolPicker.vue')).default;
      const coin=(base,market='spot')=>({id:'binance:'+market+':'+base+'USDT',symbol:base+'USDT',name:base+'/USDT',
        market,exchange:'binance',currency:'USDT',timeframes:['1m'],metadata:{basecurrency:base}});
      const spot=coin('BNB'),future=coin('BNB','usdm'),remote={...coin('BNB','stock'),symbol:'BNB',name:'BNB Company'};
      const symbols=ref([...Array.from({length:120},(_,i)=>coin('BNBHolder'+i)),future,spot]),open=ref(true),selected=[],calls=[];
      chartApi.searchSymbols=async query=>{calls.push(query);return query==='bnb'?[remote]:[]};
      const app=createApp({setup:()=>()=>h(component,{modelValue:open.value,symbols:symbols.value,title:'addWatch',
        'onUpdate:modelValue':value=>open.value=value,onSelect:id=>selected.push(id),
        onDiscovered:items=>{symbols.value=[...symbols.value,...items]}})}).use(i18n);app.mount('#app');
      const wait=async check=>{const end=performance.now()+4000;while(!check()){if(performance.now()>end)throw Error('Picker did not settle');await new Promise(r=>setTimeout(r,20))}await nextTick()};
      const rows=()=>[...document.querySelectorAll('.symbol-results button')];
      const names=()=>rows().map(row=>row.querySelector('strong').textContent);
      const enter=async text=>{const input=document.querySelector('.symbol-picker input');input.value=text;input.dispatchEvent(new Event('input',{bubbles:true}));await nextTick()};
      const filter=async name=>{[...document.querySelectorAll('.symbol-filters button')].find(button=>button.textContent===name).click();await nextTick()};
      try{
        await enter('bnb');await wait(()=>names().includes('BNB Company')&&!document.querySelector('[role=status]'));
        const first=names().slice(0,3),count=rows().length,labels=rows().slice(0,2).map(row=>row.querySelector('small').textContent);
        const list=document.querySelector('.symbol-results');list.scrollTop=list.scrollHeight;
        list.dispatchEvent(new Event('scroll'));await nextTick();const expanded=rows().length;
        await filter('Perpetual');const perpetual=names();
        await filter('All');await enter('bnb-usdt');const pair=names();
        rows()[0].click();await nextTick();
        return {first,count,expanded,labels,perpetual,pair,selected,closed:!document.querySelector('[role=dialog]'),calls};
      }finally{app.unmount()}
    `)
    assert.deepEqual(result.first, ['BNB/USDT', 'BNB/USDT', 'BNB Company'])
    assert.equal(result.count, 100)
    assert.equal(result.expanded, 123)
    assert.deepEqual(result.labels, ['Binance spot', 'Binance perpetual'])
    assert.deepEqual(result.perpetual, ['BNB/USDT'])
    assert.deepEqual(result.pair, ['BNB/USDT', 'BNB/USDT'])
    assert.deepEqual(result.selected, ['binance:spot:BNBUSDT'])
    assert.equal(result.closed, true)
    assert.ok(result.calls.includes('bnb'))
  } finally { await page.close(); await browser.close() }
})

test('the chart automatically publishes new catalog entries and pauses refreshes with its lifecycle', {
  timeout: 45_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  const browser = await browserSession()
  const page = await browser.page(await browser.context())
  try {
    const result = await page.evaluate(`
      const { ref } = await import('/test/helpers/vuePage.ts');
      const { chartApi } = await import('/src/modules/chartWorkspace/api.ts');
      const { createWorkspaceChart } = await import('/src/modules/chartWorkspace/workspaceChart.ts');
      const { OpenTradingProvider } = await import('/src/modules/chartWorkspace/provider.ts');
      const product = (base, market = 'usdm') => ({ id: 'binance:' + market + ':' + base + 'USDT',
        symbol: base + 'USDT', name: base + '/USDT', exchange: 'binance', market, currency: 'USDT',
        timezone: 'Etc/UTC', session: '24x7', timeframes: ['1m', '1h'],
        metadata: { mintick: .01, minmove: 1, pricescale: 100, mincontract: .01 } });
      const spot = product('BTC', 'spot'), etf = product('QQQ'), newProduct = product('BRANDNEW');
      let catalog = [spot], fail = false, release;
      let gate = new Promise(resolve => { release = resolve });
      const requests = [], timers = new Map();
      const fetchOriginal = window.fetch, intervalOriginal = window.setInterval, clearOriginal = window.clearInterval;
      window.fetch = async (url, init) => {
        const parsed = new URL(String(url), location.origin);
        if (parsed.pathname !== '/api/v1/chart-workspace/symbols') return fetchOriginal(url, init);
        requests.push(parsed.searchParams.get('wait'));
        if (gate) await gate;
        return new Response(JSON.stringify(fail ? { detail: 'temporary source outage' } : catalog),
          { status: fail ? 503 : 200, headers: { 'Content-Type': 'application/json' } });
      };
      window.setInterval = (callback, delay, ...args) => {
        const id = intervalOriginal(callback, delay, ...args);
        if (delay === 60000) timers.set(id, callback);
        return id;
      };
      window.clearInterval = id => { timers.delete(id); clearOriginal(id) };
      chartApi.bars = async query => ({ symbol: catalog.find(item => item.id === query.symbol), timeframe: query.timeframe,
        source: 'binance', bars: [{ time: 60000, closeTime: 120000, open: 100, high: 103, low: 99,
          close: 101, volume: 10, closed: true }] });
      chartApi.cachedBars = () => undefined;
      OpenTradingProvider.prototype.subscribe = () => () => {};
      const host = document.createElement('div'); host.style.cssText = 'width:1000px;height:600px'; document.body.append(host);
      const errors = [];
      const control = createWorkspaceChart({ host: ref(host), theme: ref('dark'), dirty() {}, refreshQuotes() {},
        log() {}, onError: error => errors.push(String(error)) });
      try {
        control.initialize([spot]);
        const pending = control.refreshCatalog(), shared = pending === control.refreshCatalog();
        const initialCount = control.symbols.value.length;
        catalog = [spot, etf]; release(); gate = undefined;
        await pending;
        const initialUpdated = control.symbols.value.some(item => item.id === etf.id);
        await control.selectSymbol(etf.id);
        const selectedEtf = control.activeSymbolId.value === etf.id;
        catalog = [spot, etf, newProduct];
        for (const refresh of timers.values()) refresh();
        await control.refreshCatalog();
        const newProductAdded = control.symbols.value.some(item => item.id === newProduct.id);
        fail = true;
        for (const refresh of timers.values()) refresh();
        await control.refreshCatalog().catch(() => {});
        const keptAfterFailure = control.symbols.value.some(item => item.id === newProduct.id);
        control.pause(); const pausedTimers = timers.size;
        fail = false; catalog = [spot, etf];
        control.resume(); await control.refreshCatalog();
        const resumedTimers = timers.size, refreshedOnReturn = control.symbols.value.length === 2;
        gate = new Promise(resolve => { release = resolve }); catalog = [spot];
        const late = control.refreshCatalog();
        control.dispose(); release(); await late;
        return { shared, initialCount, initialUpdated, selectedEtf, newProductAdded, keptAfterFailure,
          pausedTimers, resumedTimers, refreshedOnReturn, disposedTimers: timers.size,
          ignoredLateResponse: control.symbols.value.length === 2, requests, errors };
      } finally {
        control.dispose(); window.fetch = fetchOriginal;
        window.setInterval = intervalOriginal; window.clearInterval = clearOriginal;
      }
    `)
    assert.equal(result.shared, true)
    assert.equal(result.initialCount, 1)
    assert.equal(result.initialUpdated, true)
    assert.equal(result.selectedEtf, true)
    assert.equal(result.newProductAdded, true)
    assert.equal(result.keptAfterFailure, true)
    assert.equal(result.pausedTimers, 0)
    assert.equal(result.resumedTimers, 1)
    assert.equal(result.refreshedOnReturn, true)
    assert.equal(result.disposedTimers, 0)
    assert.equal(result.ignoredLateResponse, true)
    assert.ok(result.requests.length >= 5)
    assert.ok(result.requests.every(wait => wait === 'true'))
    assert.deepEqual(result.errors, [])
  } finally { await page.close(); await browser.close() }
})

test('remote search selections add to actual watchlists and comparison charts without duplicates', {
  timeout: 30_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  const browser = await browserSession({ publicSite: false }), page = await browser.page(await browser.context())
  try {
    await page.viewport(1440, 900)
    assert.deepEqual(await mountWorkspace(page), [])
    const result = await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const remote={...catalog[0],id:'yahoo:stock:REMOTE',symbol:'REMOTE',name:'Remote company',market:'stock',exchange:'NASDAQ'};
      chartApi.searchSymbols=async query=>{if(!catalog.some(item=>item.id===remote.id))catalog.push(remote);return [remote]};
      const choose=async()=>{
        const field=document.querySelector('.symbol-picker input');field.value='REMOTE';field.dispatchEvent(new Event('input',{bubbles:true}));
        await waitFor(()=>[...document.querySelectorAll('.symbol-results>button strong')].some(node=>node.textContent===remote.name));
        field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await settle();
      };
      const addWatch=async()=>{[...document.querySelectorAll('.cw-sidebar button')].find(node=>node.getAttribute('aria-label')===cw('addWatchSymbol')).click();await settle();await choose()};
      await addWatch();await waitFor(()=>!setup.listsController.pendingWatch.value.length);
      await addWatch();await waitFor(()=>!setup.listsController.pendingWatch.value.length);
      const watched=setup.listsController.watchSymbols.value.filter(id=>id===remote.id).length;
      const addComparison=async()=>{
        document.querySelector('.cw-comparisons summary').click();await settle();
        document.querySelector('.cw-comparison-menu .comparison-menu-top button').click();await settle();await choose();
      };
      await addComparison();await addComparison();
      const compared=setup.chart.comparisons.activeItems.value.filter(item=>item.symbol===remote.id).length;
      return {watched,compared,closed:!document.querySelector('.symbol-picker'),errors};
    `)
    assert.deepEqual(result, { watched: 1, compared: 1, closed: true, errors: [] })
  } finally { await page.close(); await browser.close() }
})
