import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'

let session
const browser = async () => session ??= await browserSession()
after(async () => { await session?.close() })
const options = { timeout: 45_000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER }

test('workbench reads notes once on initial selection and refreshes on demand and selection changes', options, async () => {
  const instance = await browser(), page = await instance.page(await instance.context())
  try {
    const result = await page.evaluate(`
      const {createApp,h,nextTick}=await import('/test/helpers/vuePage.ts');
      const {researchApi,useResearchWorkbench}=await import('/src/modules/research/index.ts');
      const calls=[];
      researchApi.getWorkbench=async()=>({watchlists:[{id:'w'}],items:['A','B'].map(symbol=>({symbol,id:symbol,watchlistId:'w'})),notes:[]});
      researchApi.listNotes=async(symbol,offset,limit)=>{calls.push([symbol,offset,limit]);return {items:[{symbol}],offset,total:1}};
      let view;
      const app=createApp({setup(){view=useResearchWorkbench();return ()=>h('div')}});app.mount('#app');
      await view.load();await nextTick();await view.load();view.activeItemId.value='B';await nextTick();await nextTick();
      const selected=view.itemNotes.value[0]?.symbol;app.unmount();return {calls,selected};
    `)
    assert.deepEqual(result,{calls:[['A',0,200],['A',0,200],['B',0,200]],selected:'B'})
  } finally { await page.close() }
})

test('asset notes pagination survives a concurrent watchlist addition', options, async () => {
  const instance = await browser(), page = await instance.page(await instance.context())
  try {
    const result = await page.evaluate(`
      const {createApp,createRouter,createMemoryHistory,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      const {researchApi}=await import('/src/modules/research/api.ts');
      const Page=(await import('/src/views/research/AssetResearch.vue')).default;
      const router=createRouter({history:createMemoryHistory(),routes:[{name:'AssetResearch',path:'/assets/:symbol',component:Page}]});
      await router.push('/assets/TEST');await router.isReady();
      let release;
      researchApi.getAsset=async symbol=>({symbol,assetClass:'crypto',watchItems:[],notes:Array.from({length:200},(_,id)=>({id})),notesTotal:201});
      researchApi.listNotes=()=>new Promise(resolve=>{release=()=>resolve({items:[{id:200,title:'Last note'}],total:201})});
      const app=createApp(Page).use(i18n).use(router),vm=app.mount('#app');
      await nextTick();await nextTick();
      const more=()=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===i18n.global.t('ui.loadMoreNotes'));
      more().click();await nextTick();
      vm.$.setupState.onResearchAdded('TEST',{id:'item',thesis:'Added while waiting'});
      release();await nextTick();await nextTick();
      const text=document.body.textContent;
      const result=[text.includes('Last note'),text.includes('Added while waiting'),!!more()];
      app.unmount();return result;
    `)
    assert.deepEqual(result,[true,true,false])
  } finally { await page.close() }
})

const mountScreeners = `
  const { createApp, h, nextTick, createRouter, createMemoryHistory } = await import('/test/helpers/vuePage.ts');
  const { default: i18n } = await import('/src/i18n/index.ts');
  i18n.global.locale.value = 'en';
  const { researchApi } = await import('/src/modules/research/api.ts');
  window.api = researchApi;
  window.a = await api.createScreener({ name: 'Screener A', filters: { market: 'all', symbols: [], includeWeb3: false } });
  window.b = await api.createScreener({ name: 'Screener B', filters: { market: 'all', symbols: [], includeWeb3: false } });
  window.pending = [];
  const originalFetch = window.fetch;
  window.fetch = (url, init) => String(url).includes('screener-preview')
    ? new Promise((resolve, reject) => pending.push({ resolve, reject })) : originalFetch(url, init);
  window.waitFor = async predicate => {
    const deadline = performance.now() + 5000;
    while (!await predicate()) { if (performance.now() > deadline) throw new Error('Page state did not settle'); await new Promise(requestAnimationFrame) }
    await nextTick();
  };
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }] });
  const { default: Page } = await import('/src/views/research/MarketScreeners.vue');
  const AppToastHost = (await import('/src/components/AppToastHost.vue')).default;
  window.app = createApp({ render: () => h('div', [h(Page), h(AppToastHost)]) }).use(i18n).use(router); app.mount('#app');
  await waitFor(() => document.querySelectorAll('aside button').length === 2);
  window.choose = async name => { [...document.querySelectorAll('aside button')].find(node => node.textContent.includes(name)).click(); await nextTick() };
  window.runButton = () => document.querySelector('main button.app-button-primary');
  await choose('Screener A'); runButton().click(); await waitFor(() => pending.length === 1);
`;

test('screener page keeps a late successful result with its original selection', options, async () => {
  const instance = await browser(), page = await instance.page(await instance.context())
  try {
    const result = await page.evaluate(`
      ${mountScreeners}
      await choose('Screener B');
      pending[0].resolve(new Response(JSON.stringify({ snapshotAsOf: new Date().toISOString(), historicalReplay: false,
        resultItems: [{ symbol: 'A-RESULT', market: 'spot' }], resultCount: 1 })));
      await waitFor(async () => (await api.listScreenerRuns(a.id)).items.length === 1);
      await new Promise(requestAnimationFrame);
      return { heading: document.querySelector('main h2')?.textContent, misplaced: document.querySelector('main')?.textContent.includes('A-RESULT'),
        aRuns: (await api.listScreenerRuns(a.id)).items.length, bRuns: (await api.listScreenerRuns(b.id)).items.length };
    `)
    assert.deepEqual(result, { heading: 'Screener B', misplaced: false, aRuns: 1, bRuns: 0 })
  } finally { await page.close() }
})

test('screener page ignores an old failure and its cleanup while the next selection runs', options, async () => {
  const instance = await browser(), page = await instance.page(await instance.context())
  try {
    const result = await page.evaluate(`
      ${mountScreeners}
      await choose('Screener B');
      const available = !runButton().disabled;
      if (available) { runButton().click(); await waitFor(() => pending.length === 2) }
      pending[0].reject(new Error('A failed after selection changed'));
      await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
      const protectedState = { available, busy: runButton().disabled, error: document.querySelector('[role=alert]')?.textContent ?? '' };
      if (available) {
        pending[1].resolve(new Response(JSON.stringify({ snapshotAsOf: new Date().toISOString(), historicalReplay: false,
          resultItems: [{ symbol: 'B-RESULT', market: 'spot' }], resultCount: 1 })));
        await waitFor(() => document.querySelector('main')?.textContent.includes('B-RESULT') && !runButton().disabled);
      }
      return protectedState;
    `)
    assert.deepEqual(result, { available: true, busy: true, error: '' })
  } finally { await page.close() }
})

const mountSignals = `
  const { createApp, h, nextTick, createRouter, createMemoryHistory } = await import('/test/helpers/vuePage.ts');
  const { default: i18n } = await import('/src/i18n/index.ts'); i18n.global.locale.value = 'en';
  const { researchApi } = await import('/src/modules/research/api.ts');
  window.pending = [];
  researchApi.listSignals = (query, signal) => new Promise((resolve, reject) => pending.push({ query, signal, resolve, reject }));
  researchApi.getSignalStats = async () => ({ overall: { total: 201, resolved: 0 }, confidenceCalibration: [], bySource: [], byStrategy: [] });
  const row = (symbol, id = symbol) => ({ id, symbol, timeframe: '1h', source: 'rules', outcomeStatus: 'pending', reason: '', version: 1 });
  window.waitFor = async predicate => { const deadline = performance.now() + 5000; while (!await predicate()) {
    if (performance.now() > deadline) throw new Error('Signal page did not settle: ' + document.body.textContent);
    await new Promise(requestAnimationFrame) } await nextTick() };
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }] });
  const { default: Page } = await import('/src/views/research/TradeSignalReview.vue');
  const AppToastHost = (await import('/src/components/AppToastHost.vue')).default;
  const app = createApp({ render: () => h('div', [h(Page), h(AppToastHost)]) }).use(i18n).use(router); app.mount('#app');
  await waitFor(() => pending.length === 1);
  const filter = async symbol => { const input = document.querySelector('input.app-control'); input.value = symbol;
    input.dispatchEvent(new Event('input', { bubbles: true })); await nextTick();
    [...document.querySelectorAll('button')].find(node => node.textContent === i18n.global.t('signalReview.filter')).click(); await nextTick() };
`;

for (const outcome of ['success', 'failure']) {
  test(`signal page ignores an old ${outcome} after a new filter has completed`, options, async () => {
    const instance = await browser(), page = await instance.page(await instance.context())
    try {
      const result = await page.evaluate(`
        ${mountSignals}
        pending[0].resolve({ items: [], total: 0 }); await waitFor(() => !document.body.textContent.includes(i18n.global.t('signalReview.loading')));
        await filter('BTC'); await waitFor(() => pending.length === 2);
        await filter('ETH'); await waitFor(() => pending.length === 3);
        pending[2].resolve({ items: [row('ETH/USDT')], total: 1 });
        await waitFor(() => document.querySelector('article a')?.textContent === 'ETH/USDT');
        if (input === 'success') pending[1].resolve({ items: [row('BTC/USDT')], total: 1 });
        else pending[1].reject(new Error('old BTC request failed'));
        await new Promise(requestAnimationFrame); await nextTick();
        const result = { symbol: document.querySelector('article a')?.textContent, error: document.querySelector('[role=alert]')?.textContent ?? '', canceled: pending[1].signal.aborted };
        app.unmount(); return result;
      `, outcome)
      assert.deepEqual(result, { symbol: 'ETH/USDT', error: '', canceled: true })
    } finally { await page.close() }
  })
}

test('signal page reaches record 201, preserves the displayed range after failure and recovers a shrunken last page', options, async () => {
  const instance = await browser(), page = await instance.page(await instance.context())
  try {
    const result = await page.evaluate(`
      ${mountSignals}
      const all = Array.from({ length: 201 }, (_, index) => row('S' + index, String(index)));
      pending[0].resolve({ items: all.slice(0, 200), total: all.length });
      await waitFor(() => document.querySelectorAll('article a').length === 200);
      let fail = false;
      researchApi.listSignals = async query => { if (fail) throw new Error('Network Error'); return { items: all.slice(query.offset, query.offset + query.limit), total: all.length } };
      const pageButton = key => [...document.querySelectorAll('nav button')].find(node => node.textContent === i18n.global.t('signalReview.' + key));
      pageButton('nextPage').click(); await waitFor(() => document.querySelectorAll('article a').length === 1);
      const lastSymbol = document.querySelector('article a').textContent;
      fail = true; pageButton('previousPage').click(); await waitFor(() => document.querySelector('[role=alert]'));
      const failed = { symbol: document.querySelector('article a').textContent, range: document.querySelector('nav span').textContent, enabled: !pageButton('previousPage').disabled };
      fail = false;
      researchApi.setSignalArchived = async () => { all.pop(); return {} };
      [...document.querySelectorAll('article button')].find(node => node.textContent === i18n.global.t('signalReview.archive')).click();
      await waitFor(() => document.querySelectorAll('article a').length === 200 && !document.querySelector('nav'));
      const result = { lastSymbol, failed, afterArchive: document.querySelectorAll('article a').length, error: document.querySelector('[role=alert]')?.textContent ?? '' };
      app.unmount(); return result;
    `)
    assert.equal(result.lastSymbol, 'S200')
    assert.equal(result.failed.symbol, 'S200')
    assert.match(result.failed.range, /201.*201.*201/)
    assert.equal(result.failed.enabled, true)
    assert.equal(result.afterArchive, 200)
    assert.equal(result.error, '')
  } finally { await page.close() }
})


test('workbench keeps the original edit version and isolates in-flight notes and alerts', options, async () => {
  const instance = await browser(), page = await instance.page(await instance.context())
  try {
    const result = await page.evaluate(`
      const {createApp,createRouter,createMemoryHistory,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      const {researchApi}=await import('/src/modules/research/api.ts');
      const Page=(await import('/src/views/research/ResearchWorkbench.vue')).default;
      const router=createRouter({history:createMemoryHistory(),routes:[{path:'/',component:Page}]});
      await router.push('/');await router.isReady();
      let version=1, release;
      const updates=[], observations=[];
      researchApi.getWorkbench=async()=>({watchlists:[{id:'w',name:'List'}],items:['BTC','ETH'].map(symbol=>({
        symbol,id:symbol,displayName:symbol,tags:[],watchlistId:'w',thesis:'server'+version,version
      })),notes:[],alerts:[],events:[]});
      researchApi.listNotes=async()=>({items:[],total:0});
      researchApi.updateItem=async(id,body)=>{updates.push([id,body.expectedVersion,body.thesis]);return {...body,id,version:++version}};
      researchApi.createNote=researchApi.createAlert=body=>new Promise(resolve=>release=()=>resolve({...body,id:'new'}));
      const app=createApp(Page).use(i18n).use(router),s=app.mount('#app').$.setupState;
      await nextTick();await nextTick();await s.load();
      s.activeItemId='BTC';s.editItem.thesis='mine';version=2;await s.load();await nextTick();
      observations.push(s.draftConflict,s.editItem.thesis,s.activeItem.thesis);
      await s.saveActiveItem();observations.push(updates.length);
      s.resolveDraft(true);await s.saveActiveItem();
      s.editItem.thesis='another';version=4;await s.load();s.resolveDraft(false);
      observations.push(s.editItem.thesis,s.draftConflict);
      s.noteForm.content='BTC text';s.alertForm.name='BTC price';s.alertForm.threshold=100;
      const note=s.submitNote();observations.push(s.draft.notePending);await s.submitNote();s.activeItemId='ETH';
      observations.push(s.noteForm.content,s.alertForm.name,s.alertForm.threshold);
      s.noteForm.content='ETH text';release();await note;
      observations.push(s.noteForm.content);
      s.activeItemId='BTC';observations.push(s.noteForm.content,s.alertForm.name,s.alertForm.threshold);
      const alert=s.submitAlert();observations.push(s.draft.alertPending);await s.submitAlert();s.activeItemId='ETH';s.alertForm.name='ETH price';release();await alert;
      observations.push(s.alertForm.name);
      const next=s.submitNote();s.noteForm.content='changed while saving';release();await next;
      observations.push(s.noteForm.content);
      researchApi.createNote=researchApi.createAlert=async()=>{throw new Error('save failed')};
      await s.submitNote();await s.submitAlert();
      observations.push(s.noteForm.content,s.alertForm.name,s.draft.notePending,s.draft.alertPending);
      app.unmount();return {updates,observations};
    `)
    assert.deepEqual(result, {updates:[['BTC',2,'mine']],observations:[
      true,'mine','server2',0,'server4',false,true,'','','','ETH text','','BTC price',100,true,'ETH price','changed while saving',
      'changed while saving','ETH price',false,false,
    ]})
  } finally { await page.close() }
})

test('browser research keeps the committed item when a stale draft is saved', options, async () => {
  const instance = await browser(), page = await instance.page(await instance.context())
  try {
    const result = await page.evaluate(`
      const {createBrowserResearchApi} = await import('/src/modules/research/browserResearch.ts');
      const api = createBrowserResearchApi({});
      const list = await api.createWatchlist({name: "Conflicts"});
      const item = {watchlistId:list.id, symbol:'BTCUSDT'};
      const original = await api.createItem(item);
      const draft = {...item,expectedVersion:original.version};
      await api.updateItem(original.id,{...draft,thesis:'remote'});
      let conflict;
      try { await api.updateItem(original.id,{...draft,thesis:'stale'}) } catch(e) { conflict=e.status }
      const saved = (await api.getWorkbench()).items.find(row=>row.id===original.id);
      return [conflict, saved.version, saved.thesis];
    `)
    assert.deepEqual(result, [409, 2, 'remote'])
  } finally { await page.close() }
})
