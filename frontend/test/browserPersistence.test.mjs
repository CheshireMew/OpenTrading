import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'

// Exact historical producer, not a handwritten approximation of the v1 store.
const legacy = readFileSync(new URL('./fixtures/browser-history/browserStore.v1.ts', import.meta.url))
assert.equal(createHash('sha256').update(legacy).digest('hex'), '28b57307077ef5db53603f9cd3c95eebb83abddcbb6af66d7e41fea74a0da72d')
let session, fixture
const browser = async () => session ??= await browserSession()
after(async () => { await session?.close() })
// Resource-free collection preserves the identities used by the normal runner.
const options = { timeout: 45_000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER }

async function historicalRun() {
  if (!fixture) {
    const { runPineComputation } = await import('../src/modules/chartWorkspace/pineComputation.mjs')
    const start = Date.UTC(2024, 0, 1), interval = 3_600_000
    const bars = Array.from({ length: 12_050 }, (_, i) => ({ time: start + i * interval, closeTime: start + (i + 1) * interval,
      open: 100, high: 102, low: 99, close: 100 + i % 10 / 10, volume: 1, closed: true }))
    const source = '//@version=6\nstrategy("Persistence", initial_capital=10000)\nif bar_index == 1\n    strategy.entry("L", strategy.long, qty=1)\nif bar_index == 10\n    strategy.close("L")'
    const request = { script_id: 'persistence-fixture', script_version: 1, script_source: source,
      symbol: 'binance:spot:ETHUSDT', timeframe: '1h', start, end: bars.at(-1).closeTime, inputs: {}, props: {} }
    const symbol = { id: request.symbol, symbol: 'ETHUSDT', name: 'ETH/USDT', exchange: 'binance', market: 'spot', currency: 'USDT',
      timezone: 'Etc/UTC', session: '24x7', close_only: false, metadata: { mintick: 0.01, minmove: 1, pricescale: 100, pointvalue: 1 } }
    const result = await runPineComputation({ source, request, symbol, bars, frozen: true }, {
      hash: async value => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    })
    assert.equal(result.equity.length, bars.length)
    fixture = JSON.parse(JSON.stringify({ run: { id: 'historical-' + randomUUID(), status: 'completed', progress: 100, created_at: Date.now(),
      request, recording: 'report', summary: result.summary, provenance: result.provenance }, result }
    ))
  }
  return fixture
}

async function legacyPage() {
  const instance = await browser(), context = await instance.context(), page = await instance.page(context)
  const value = await historicalRun()
  await page.evaluate(`const store = await import('/test/fixtures/browser-history/browserStore.v1.ts');
    await store.restoreBrowserRecords({ ['pine-run:' + input.run.id]: input });`, value)
  await page.close()
  return { context, page: await instance.page(context), value }
}

const observeReads = `
  const counts = { rows: 0, bytes: 0 };
  const observe = value => {
    if (!value) return;
    counts.bytes += new TextEncoder().encode(JSON.stringify(value)).byteLength;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (item?.run && item.result) {
        for (const rows of Object.values(item.result)) if (Array.isArray(rows)) counts.rows += rows.length;
      } else if (item && typeof item.equity === 'number' && typeof item.time === 'number') counts.rows++;
    }
  };
  for (const method of ['get', 'getAll', 'openCursor']) {
    const original = IDBObjectStore.prototype[method];
    IDBObjectStore.prototype[method] = function(...args) {
      const request = original.apply(this, args);
      request.addEventListener('success', () => observe(method === 'openCursor' ? request.result?.value : request.result));
      return request;
    };
  }
`

test('backup remaps a conflicting screener and every saved run to the copied parent', options, async () => {
  const instance = await browser(), context = await instance.context()
  let page = await instance.page(context)
  const original = await page.evaluate(`
    const { createBrowserResearchApi } = await import('/src/modules/research/browserResearch.ts');
    const backup = await import('/src/modules/chartWorkspace/browserDataBackup.ts');
    const api = createBrowserResearchApi({});
    const screener = await api.createScreener({ name: 'Imported screener', filters: { market: 'all', symbols: [] } });
    const originalFetch = window.fetch;
    window.fetch = (url, init) => String(url).includes('/screener-preview')
      ? Promise.resolve(new Response(JSON.stringify({ snapshotAsOf: new Date().toISOString(), evaluatedAt: new Date().toISOString(), filters: screener.filters, resultCount: 1, resultItems: [{ symbol: 'BTCUSDT' }], historicalReplay: false }))) : originalFetch(url, init);
    const run = await api.runScreener(screener.id);
    const exported = await backup.exportBrowserData();
    await api.updateScreener(screener.id, { expectedVersion: screener.version, name: 'Keep current screener', filters: screener.filters });
    await backup.importBrowserData(JSON.stringify(exported));
    return { screener: screener.id, run: run.id };
  `)
  await page.close(); page = await instance.page(context)
  const result = await page.evaluate(`
    const api = (await import('/src/modules/research/browserResearch.ts')).createBrowserResearchApi({});
    const rows = (await api.listScreeners()).items;
    const copy = rows.find(row => row.name === 'Imported screener');
    const copiedRuns = (await api.listScreenerRuns(copy.id)).items;
    const originalRuns = (await api.listScreenerRuns(input.screener)).items;
    return { copiedParent: copy.id !== input.screener, keptOriginal: originalRuns[0]?.id === input.run,
      copiedRun: copiedRuns[0]?.id !== input.run, copiedCount: copiedRuns.length, symbol: copiedRuns[0]?.resultItems[0]?.symbol };
  `, original)
  assert.deepEqual(result, { copiedParent: true, keptOriginal: true, copiedRun: true, copiedCount: 1, symbol: 'BTCUSDT' })
  await page.close()
})

test('a complete Pine report survives an actual browser restart in its own profile', options, async () => {
  const instance = await browser(), value = await historicalRun()
  let page = await instance.page()
  await page.evaluate(`await (await import('/src/modules/personal/browserStore.ts')).browserPineStore.restore(input);`, value)
  await page.close(); await instance.restart(); page = await instance.page()
  const result = await page.evaluate(`
    const pine = (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
    const run = await pine.getRun(input);
    const tail = await pine.records(input, 'equity', 12000, 100);
    return { status: run.status, progress: run.progress, tail };
  `, value.run.id)
  assert.equal(result.status, 'completed')
  assert.equal(result.progress, null)
  assert.equal(result.tail.total, value.result.equity.length)
  assert.deepEqual(result.tail.items, value.result.equity.slice(12000))
  await page.close()
})

test('browser backup preserves copied descendants and survives a new page', options, async () => {
  const instance = await browser(), context = await instance.context()
  let page = await instance.page(context)
  const identities = await page.evaluate(`
    const { createBrowserResearchApi } = await import('/src/modules/research/browserResearch.ts');
    const backup = await import('/src/modules/chartWorkspace/browserDataBackup.ts');
    const api = createBrowserResearchApi({});
    const list = await api.createWatchlist({ name: 'Backup list', description: '' });
    const item = await api.createItem({ watchlistId: list.id, symbol: 'BTC/USDT' });
    const note = await api.createNote({ watchItemId: item.id, symbol: item.symbol, title: 'Linked note', content: 'Keep' });
    const alert = await api.createAlert({ watchItemId: item.id, symbol: item.symbol, name: 'Linked alert', metric: 'price', operator: 'gte', threshold: 100, configuration: {} });
    const preferences={
      'opentrading:preferences:replay':JSON.stringify({speed:60,synchronized:false}),
      'opentrading_page_snapshot:tools:compare':JSON.stringify({version:2,savedAt:Date.now(),data:{config:{symbolA:'ETH',symbolB:'BTC',days:7,timeframe:'1d'}}}),
      'opentrading:equity-catalog-layout':'matrix','opentrading:sidebar-collapsed':'true',
      'opentrading:pattern-search-defaults':JSON.stringify({bars:120,horizon:60}),
    };
    for(const [key,value] of Object.entries(preferences))localStorage.setItem(key,value);
    const exported = await backup.exportBrowserData();
    for(const key of Object.keys(preferences))localStorage.setItem(key,'changed-after-export');
    await api.updateWatchlist(list.id, { name: 'Current edited list', expectedVersion: list.version });
    await backup.importBrowserData(JSON.stringify(exported));
    return { list: list.id, item: item.id, note: note.id, alert: alert.id, preferences, exportedPreferences:exported.preferences };
  `)
  for(const [key,value] of Object.entries(identities.preferences))assert.equal(identities.exportedPreferences[key],value,key)
  await page.close()
  page = await instance.page(context)
  const result = await page.evaluate(`
    const { createBrowserResearchApi } = await import('/src/modules/research/browserResearch.ts');
    const state = await createBrowserResearchApi({}).getWorkbench();
    const imported = state.watchlists.find(row => row.name === 'Backup list');
    const child = state.items.find(row => row.watchlistId === imported?.id);
    for(const [key,value] of Object.entries(input.preferences))if(localStorage.getItem(key)!==value)throw Error('Preference did not restore: '+key);
    return { copied: imported?.id !== input.list, original: state.items.some(row => row.id === input.item && row.watchlistId === input.list),
      items: state.items.filter(row => row.watchlistId === imported?.id).length,
      notes: state.notes.filter(row => row.watchItemId === child?.id).length,
      alerts: state.alerts.filter(row => row.watchItemId === child?.id).length,
      eventsValid: state.events.every(row => [...state.watchlists, ...state.items, ...state.notes, ...state.alerts].some(entity => entity.id === row.entityId)) };
  `, identities)
  assert.deepEqual(result, { copied: true, original: true, items: 1, notes: 1, alerts: 1, eventsValid: true })
  await page.close()
})

test('Pine run lists read metadata instead of complete report payloads', options, async () => {
  const { page, value } = await legacyPage()
  const result = await page.evaluate(`
    const { browserPineRuns } = await import('/src/modules/chartWorkspace/browserPineRuns.ts');
    await browserPineRuns.getRun(input);
    ${observeReads}
    const runs = await browserPineRuns.runs();
    return { exists: runs.some(row => row.id === input), ...counts };
  `, value.run.id)
  assert.equal(result.exists, true)
  assert.equal(result.rows, 0, `list decoded ${result.rows} report rows (${result.bytes} bytes)`)
  await page.close()
})

test('Pine pages and backups preserve historical reports without reading entire results per page', options, async () => {
  const { context, page, value } = await legacyPage()
  const result = await page.evaluate(`
    const { browserPineRuns } = await import('/src/modules/chartWorkspace/browserPineRuns.ts');
    await browserPineRuns.getRun(input);
    ${observeReads}
    const page = await browserPineRuns.records(input, 'equity', 11, 7);
    return { page, ...counts };
  `, value.run.id)
  assert.equal(result.page.total, value.result.equity.length)
  assert.deepEqual(result.page.items, value.result.equity.slice(11, 18))
  assert.ok(result.rows <= 7, `one page decoded ${result.rows} report rows (${result.bytes} bytes)`)
  const exported = await page.evaluate(`return await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).exportBrowserData();`)
  assert.deepEqual(exported.records['pine-run:' + value.run.id].result, value.result)
  await page.close()
  const instance = await browser(), importedContext = await instance.context()
  let reopened = await instance.page(importedContext)
  await reopened.evaluate(`await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).importBrowserData(JSON.stringify(input));`, exported)
  await reopened.close()
  reopened = await instance.page(importedContext)
  const tail = await reopened.evaluate(`return await (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns.records(input, 'equity', 10_000, 10_000);`, value.run.id)
  assert.deepEqual(tail.items, value.result.equity.slice(10_000))
  assert.equal(tail.total, value.result.equity.length)
  assert.ok(context)
  await reopened.close()
})

for (const action of ['delete', 'edit']) test(`browser lifecycle: a late screener preview cannot survive ${action}`, options, async () => {
  const instance = await browser(), context = await instance.context()
  const page = await instance.page(context), other = await instance.page(context)
  const screener = await page.evaluate(`
    const { createBrowserResearchApi } = await import('/src/modules/research/browserResearch.ts');
    window.api = createBrowserResearchApi({});
    const row = await api.createScreener({ name: 'Racing screener', filters: { market: 'all', limit: 100 } });
    window.fetch = () => new Promise(resolve => { window.previewResponse = resolve });
    window.preview = api.runScreener(row.id).then(() => ({ accepted: true }), error => ({ status: error.status }));
    while (!window.previewResponse) await new Promise(resolve => setTimeout(resolve, 0));
    return row;
  `)
  await other.evaluate(`
    const { createBrowserResearchApi } = await import('/src/modules/research/browserResearch.ts');
    const api = createBrowserResearchApi({});
    if (input.action === 'delete') await api.deleteScreener(input.row.id, input.row.version);
    else await api.updateScreener(input.row.id, { expectedVersion: input.row.version, name: 'New filters', filters: { market: 'spot', limit: 10 } });
  `, { action, row: screener })
  const outcome = await page.evaluate(`
    window.previewResponse(new Response(JSON.stringify({ snapshotAsOf: '2026-11-25T00:00:00Z', filters: {}, items: [], total: 0 })));
    return await window.preview;
  `)
  await page.close(); await other.close()
  const reopened = await instance.page(context)
  const runs = await reopened.evaluate(`return await (await import('/src/modules/research/browserResearch.ts')).createBrowserResearchApi({}).listScreenerRuns(input);`, screener.id)
  assert.deepEqual(outcome, { status: action === 'delete' ? 404 : 409 })
  assert.equal(runs.items.length, 0)
  await reopened.close()
})

const pendingPine = `
  window.pine = (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
  window.owned = [];
  window.fetch = (_url, options = {}) => new Promise((_resolve, reject) => {
    options.signal?.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true });
  });
`
const cancelOwned = `await Promise.allSettled(window.owned.map(id => window.pine.cancel(id)));`

test('browser lifecycle: Pine admission reserves before asynchronous persistence', options, async () => {
  const instance = await browser(), context = await instance.context(), page = await instance.page(context)
  try {
    const accepted = await page.evaluate(`
      ${pendingPine}
      const results = await Promise.allSettled([pine.run(input), pine.run(input), pine.run(input)]);
      window.owned = results.filter(row => row.status === 'fulfilled').map(row => row.value.id);
      return { accepted: owned.length, rejected: results.filter(row => row.status === 'rejected').length };
    `, (await historicalRun()).run.request)
    assert.deepEqual(accepted, { accepted: 2, rejected: 1 })
  } finally { await page.evaluate(cancelOwned); await page.close() }
})

test('browser lifecycle: Pine slots are shared by tabs and released by cancellation', options, async () => {
  const instance = await browser(), context = await instance.context()
  const page = await instance.page(context), other = await instance.page(context)
  const request = (await historicalRun()).run.request
  try {
    const ids = await page.evaluate(`
      ${pendingPine}
      window.owned = (await Promise.all([pine.run(input), pine.run(input)])).map(row => row.id);
      return owned;
    `, request)
    const blocked = await other.evaluate(`
      ${pendingPine}
      try { const run = await pine.run(input); owned.push(run.id); return false } catch { return true }
    `, request)
    assert.equal(blocked, true, 'a third run in another tab must not acquire a slot')
    await page.evaluate(`await pine.cancel(input); owned = owned.filter(id => id !== input);`, ids[0])
    const replacement = await other.evaluate(`const run = await pine.run(input); owned.push(run.id); return run.status;`, request)
    assert.equal(replacement, 'loading')
  } finally {
    await page.evaluate(cancelOwned); await other.evaluate(cancelOwned)
    await page.close(); await other.close()
  }
})

test('browser lifecycle: failed Pine storage upgrade preserves genuine v1 data and retries', options, async () => {
  const { context, page, value } = await legacyPage()
  const rollback = await page.evaluate(`
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(...args) {
      if (this.transaction.mode === 'versionchange') throw new DOMException('Injected quota failure', 'QuotaExceededError');
      return original.apply(this, args);
    };
    let failed = false;
    try { await (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns.getRun(input.run.id) } catch { failed = true }
    IDBObjectStore.prototype.put = original;
    const old = await (await import('/test/fixtures/browser-history/browserStore.v1.ts')).browserRecord('pine-run:' + input.run.id);
    return { failed, preserved: JSON.stringify(old) === JSON.stringify(input) };
  `, value)
  assert.deepEqual(rollback, { failed: true, preserved: true })
  await page.close()
  const reopened = await (await browser()).page(context)
  const result = await reopened.evaluate(`return await (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns.records(input, 'equity', 12000, 100);`, value.run.id)
  assert.deepEqual(result.items, value.result.equity.slice(12000))
  await reopened.close()
})

test('backup import rolls documents, research, reports and selections back together on quota failure', options, async () => {
  const instance = await browser(), page = await instance.page(await instance.context()), report = await historicalRun()
  try {
    const result = await page.evaluate(`
      const {createBrowserResearchApi}=await import('/src/modules/research/browserResearch.ts');const api=createBrowserResearchApi({});
      const {browserWorkspaceDocuments:documents}=await import('/src/modules/chartWorkspace/api.ts');
      const backup=await import('/src/modules/chartWorkspace/browserDataBackup.ts');
      const {browserPineStore}=await import('/src/modules/personal/browserStore.ts');
      const {readDraft,writeDraft}=await import('/src/modules/chartWorkspace/drafts.ts');
      await api.createWatchlist({name:'Current'});await writeDraft('last-layout','current-layout');
      const data=await backup.exportBrowserData(),date=new Date().toISOString();
      data.documents.push({kind:'scripts',document:{id:'incoming-script',name:'Incoming',data:{source:'plot(close)'},version:1,updated_at:Date.now(),readonly:false}});
      data.records.research.watchlists.push({id:'incoming-list',name:'Incoming',description:'',position:1,version:1,createdAt:date,updatedAt:date,archivedAt:null});
      data.records['pine-run:'+input.run.id]=input;data.selection.layout='incoming-layout';
      const original=IDBObjectStore.prototype.put;let rejected=false;
      IDBObjectStore.prototype.put=function(...args){if(this.name==='pine-runs')throw new DOMException('controlled quota','QuotaExceededError');return original.apply(this,args)};
      try{await backup.importBrowserData(JSON.stringify(data))}catch{rejected=true}finally{IDBObjectStore.prototype.put=original}
      const rolledBack={rejected,scripts:(await documents.list('scripts')).length,lists:(await api.getWorkbench()).watchlists.length,runs:(await browserPineStore.list()).length,selection:await readDraft('last-layout')};
      await backup.importBrowserData(JSON.stringify(data));await backup.importBrowserData(JSON.stringify(data));
      return {rolledBack,restored:{scripts:(await documents.list('scripts')).length,lists:(await api.getWorkbench()).watchlists.length,runs:(await browserPineStore.list()).length,selection:await readDraft('last-layout')}};
    `, report)
    assert.deepEqual(result, { rolledBack: { rejected: true, scripts: 0, lists: 1, runs: 0, selection: 'current-layout' }, restored: { scripts: 1, lists: 2, runs: 1, selection: 'incoming-layout' } })
  } finally { await page.close() }
})

test('genuine v1 research migrates to indexed entities and polling never reads its event history', options, async () => {
  const instance=await browser(),page=await instance.page(await instance.context())
  try {
    const result=await page.evaluate(`
      const date='2026-01-01T00:00:00.000Z';
      const state={watchlists:[{id:'list',name:'Kept',description:'',position:0,version:1,createdAt:date,updatedAt:date,archivedAt:null}],
        items:[{id:'item',watchlistId:'list',symbol:'BTC/USDT',assetClass:'crypto',displayName:'BTC',thesis:'Kept',targetPrice:null,invalidationPrice:null,tags:[],sourceContext:{},position:0,version:1,createdAt:date,updatedAt:date,archivedAt:null}],
        notes:[{id:'note',watchItemId:'item',symbol:'BTC/USDT',kind:'thesis',title:'Kept note',content:'Original content',snapshot:{},version:1,occurredAt:date,createdAt:date,updatedAt:date,archivedAt:null}],alerts:[],screeners:[],screenerRuns:[],
        events:Array.from({length:1000},(_,i)=>({id:'event-'+String(i).padStart(4,'0'),entityType:'note',entityId:'note',symbol:'BTC/USDT',kind:'note_created',title:'Old',body:'',payload:{},occurredAt:date,createdAt:date,acknowledgedAt:null}))};
      const old=await import('/test/fixtures/browser-history/browserStore.v1.ts');await old.restoreBrowserRecords({research:state});
      const {createBrowserResearchApi,evaluateBrowserAlerts}=await import('/src/modules/research/browserResearch.ts');const api=createBrowserResearchApi({});
      const notes=await api.listNotes('BTC/USDT');
      await api.createAlert({symbol:'BTC/USDT',name:'Price',metric:'price',operator:'gt',threshold:100,configuration:{chartSymbolId:'binance:spot:BTCUSDT',once:true},notificationChannels:['in_app']});
      let eventRows=0,blobReads=0;const original=IDBObjectStore.prototype.getAll,originalGet=IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.getAll=function(...args){const request=original.apply(this,args);if(this.name==='research-events')request.addEventListener('success',()=>{eventRows+=request.result.length});return request};
      IDBObjectStore.prototype.get=function(...args){if(this.name==='records'&&args[0]==='research')blobReads++;return originalGet.apply(this,args)};
      window.fetch=async()=>new Response(JSON.stringify([{id:'binance:spot:BTCUSDT',price:200,updated_at:Date.now()}]));
      const evaluated=await evaluateBrowserAlerts();IDBObjectStore.prototype.getAll=original;IDBObjectStore.prototype.get=originalGet;
      const db=await import('/src/modules/personal/browserDatabase.ts');const blob=await db.personalTransaction(['records'],'readonly',tx=>db.idbValue(tx.objectStore('records').get('research')));
      const events=await api.listEvents('',false,20);
      return {note:notes.items[0].content,totalNotes:notes.total,triggered:evaluated.triggeredCount,eventRows,blobReads,blobRemoved:blob===undefined,events:events.total,page:events.items.length};
    `)
    assert.deepEqual(result,{note:'Original content',totalNotes:1,triggered:1,eventRows:0,blobReads:0,blobRemoved:true,events:1002,page:20})
  } finally {await page.close()}
})

test('legacy documents, historical revisions, tombstones and drafts migrate without the API', options, async()=>{
  const instance=await browser(),page=await instance.page(await instance.context())
  try {
    const result=await page.evaluate(`
      const open=(name,upgrade)=>new Promise((resolve,reject)=>{const request=indexedDB.open(name,1);request.onupgradeneeded=()=>upgrade(request.result);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});
      const legacy=await open('opentrading-personal-data',db=>{db.createObjectStore('documents',{keyPath:['kind','id']}).createIndex('kind','kind');db.createObjectStore('revisions',{keyPath:['kind','id','version']});db.createObjectStore('metadata')});
      const doc={id:'mine',name:'My script',data:{source:'plot(close)'},version:2,updated_at:1,readonly:false};
      await new Promise((resolve,reject)=>{const tx=legacy.transaction(['documents','revisions','metadata'],'readwrite');tx.objectStore('documents').put({kind:'scripts',id:'mine',document:doc,archived:false});tx.objectStore('revisions').put({kind:'scripts',id:'mine',version:1,document:{...doc,version:1,data:{source:'plot(open)'}}});tx.objectStore('metadata').put(true,'migrated:scripts');tx.objectStore('metadata').put(1,'deleted:scripts:removed');tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error)});legacy.close();
      const drafts=await open('opentrading-chart-workspace',db=>db.createObjectStore('drafts'));
      await new Promise((resolve,reject)=>{const tx=drafts.transaction('drafts','readwrite');tx.objectStore('drafts').put({source:'unsaved source',dirty:true},'pine:mine');tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error)});drafts.close();
      const {browserWorkspaceDocuments:documents}=await import('/src/modules/chartWorkspace/api.ts');const {readDraft}=await import('/src/modules/chartWorkspace/drafts.ts');
      let deletedStatus;try{await documents.save('scripts','removed',{name:'Late save',data:{source:'plot(close)'},expected_version:0})}catch(error){deletedStatus=error.status}
      return {source:(await documents.get('scripts','mine')).data.source,previous:(await documents.get('scripts','mine',1)).data.source,draft:await readDraft('pine:mine'),deletedStatus};
    `)
    assert.deepEqual(result,{source:'plot(close)',previous:'plot(open)',draft:{source:'unsaved source',dirty:true},deletedStatus:404})
  } finally {await page.close()}
})

test('layout view revisions stay bounded and restore pinned drafts and price scales', options, async () => {
  const instance=await browser(),page=await instance.page(await instance.context())
  try {
    const result=await page.evaluate(`
      const {createBrowserDocuments}=await import('/src/modules/chartWorkspace/browserDocuments.ts')
      const {personalTransaction,idbValue}=await import('/src/modules/personal/browserDatabase.ts')
      const docs=createBrowserDocuments({list:async()=>[],version:async()=>{throw Error('unexpected fallback')}})
      const id='viewport'
      for(let i=1;i<=68;i++){
        const ext={'opentrading.viewport':{from:i,to:i+1},'opentrading.priceScale':{range:i},'opentrading.pine':[{script:'A'.repeat(5000)}]}
        const data={state:{charts:[{ext}]},name:i<60?'old':'new'}
        await docs.save('layouts',id,{name:'price',expected_version:i-1,data})
        if(i===2)await personalTransaction(['drafts'],'readwrite',tx=>{tx.objectStore('drafts').put({version:2,pending:true},'layout:'+id)})
      }
      const rows=await personalTransaction(['revisions'],'readonly',tx=>idbValue(tx.objectStore('revisions').getAll()))
      const old=await docs.get('layouts',id,2),latest=await docs.get('layouts',id,67)
      return [old.data.state.charts[0].ext['opentrading.viewport'].from,latest.data.state.charts[0].ext['opentrading.priceScale'].range,
        latest.data.name,rows.length,rows.filter(r=>r.document).length]`)
    assert.deepEqual(result,[2,67,'new',36,4])
  }finally{await page.close()}
})

test('legacy acceptance layouts are removed without affecting user layouts or other documents', options, async () => {
  const instance = await browser(), page = await instance.page(await instance.context())
  try {
    const result = await page.evaluate(`
      const {personalDatabase,personalTransaction,idbValue}=await import('/src/modules/personal/browserDatabase.ts');
      const {createBrowserDocuments}=await import('/src/modules/chartWorkspace/browserDocuments.ts');
      const {readDraft}=await import('/src/modules/chartWorkspace/drafts.ts');
      const retired=[['cda436c6-284e-413c-a7f6-58a9b15072bf','工作台验收'],['e3f14b4c-edec-4999-b3e1-fc0a34210f93','内置浏览器验收']];
      const doc=(id,name)=>({id,name,data:{state:{charts:[]}},version:2,updated_at:1,readonly:false});
      const current=doc('default','默认布局'),user=doc('user-layout','工作台验收');
      const removed=retired.map(([id,name])=>doc(id,name));
      await personalDatabase();
      await personalTransaction(['documents','revisions','metadata','drafts'],'readwrite',tx=>{
        for(const document of [current,user,...removed]){
          tx.objectStore('documents').put({kind:'layouts',id:document.id,document,archived:false});
          for(const version of [1,2])tx.objectStore('revisions').put({kind:'layouts',id:document.id,version,document:{...document,version}});
          tx.objectStore('drafts').put({version:2,data:document.data,pending:true},'layout:'+document.id);
        }
        tx.objectStore('documents').put({kind:'scripts',id:removed[0].id,document:removed[0],archived:false});
        tx.objectStore('metadata').put(true,'migrated:layouts');
        tx.objectStore('drafts').put(removed[0].id,'last-layout');
      });
      const legacy={list:async()=>[],version:async()=>{throw Error('Removed history must not reach the legacy API')}};
      const documents=createBrowserDocuments(legacy);
      const layouts=await documents.list('layouts');
      const revisions=await personalTransaction(['revisions'],'readonly',tx=>idbValue(tx.objectStore('revisions').getAllKeys()));
      const lateWrites=await Promise.all(removed.map(async document=>{try{await documents.save('layouts',document.id,{...document,expected_version:2});return 200}catch(error){return error.status}}));
      const history=await Promise.all(removed.map(async document=>{try{await documents.get('layouts',document.id,1);return 200}catch(error){return error.status}}));
      const drafts=await Promise.all(removed.map(document=>readDraft('layout:'+document.id)));
      const remaining=await createBrowserDocuments(legacy).list('layouts');
      return {ids:layouts.map(row=>row.id).sort(),revisions:revisions.filter(key=>retired.some(([id])=>key[0]==='layouts'&&key[1]===id)).length,
        lateWrites,history,draftsGone:drafts.every(value=>value===undefined),selectionGone:await readDraft('last-layout')===undefined,
        defaultDraft:!!await readDraft('layout:default'),scriptKept:!!await documents.get('scripts',removed[0].id),
        repeat:remaining.map(row=>row.id).sort()};
    `)
    assert.deepEqual(result, { ids: ['default', 'user-layout'], revisions: 0, lateWrites: [404, 404], history: [404, 404],
      draftsGone: true, selectionGone: true, defaultDraft: true, scriptKept: true, repeat: ['default', 'user-layout'] })
  } finally { await page.close() }
})

test('legacy acceptance layout cleanup also covers first import and preserves renamed layouts', options, async () => {
  const instance = await browser(), page = await instance.page(await instance.context())
  try {
    const result = await page.evaluate(`
      const {createBrowserDocuments}=await import('/src/modules/chartWorkspace/browserDocuments.ts');
      const doc=(id,name)=>({id,name,data:{},version:1,updated_at:1,readonly:false});
      const renamed=doc('cda436c6-284e-413c-a7f6-58a9b15072bf','My layout');
      const retired=doc('e3f14b4c-edec-4999-b3e1-fc0a34210f93','内置浏览器验收');
      const documents=createBrowserDocuments({list:async()=>[renamed,retired],version:async()=>{throw Error('Unexpected legacy read')}});
      return {names:(await documents.list('layouts')).map(row=>row.name),renamed:(await documents.get('layouts',renamed.id)).name};
    `)
    assert.deepEqual(result, { names: ['My layout'], renamed: 'My layout' })
  } finally { await page.close() }
})

test('v8 Pine history upgrades in batches and filtered pages reuse only current keys',options,async()=>{
  const instance=await browser(),page=await instance.page(await instance.context(),{evaluateTimeout:40000})
  try{
    const result=await page.evaluate(`
      // Seed the v8 stores used by this migration, with the source in metadata
      // and report rows stored separately.
      await new Promise((resolve,reject)=>{
        const req=indexedDB.open('opentrading-browser-records',8);
        req.onupgradeneeded=()=>{
          const db=req.result;
          for(const name of ['metadata','documents','drafts','revisions','pine-rows'])db.createObjectStore(name);
          const runs=db.createObjectStore('pine-runs');
          runs.createIndex('created','run.created_at');runs.createIndex('status','run.status');
          for(let i=0;i<5000;i++){
            const id='r'+i;
            runs.put({run:{id,created_at:1700000000000+i,status:'completed',
              request:{symbol:i%2?'BTC/USDT':'ETH/USDT',script_name:'Sample '+i,source:'s'.repeat(1500)}},
              result:{roi:i}},id);
          }
        };
        req.onsuccess=()=>{req.result.close();resolve()};req.onerror=()=>reject(req.error);
      });
      const {browserPineStore:store}=await import('/src/modules/personal/browserStore.ts');
      const {personalDatabase}=await import('/src/modules/personal/browserDatabase.ts');
      const {createBrowserPineStore}=await import('/src/modules/personal/browserPineStore.ts');
      let scans=0;
      const original=IDBObjectStore.prototype.getAllKeys;
      IDBObjectStore.prototype.getAllKeys=function(...args){
        if(this.name==='pine-history'){scans++;if(!args[1])throw Error('Unbounded search')}
        return original.apply(this,args);
      };
      const start=performance.now(),db=await personalDatabase(),timings={upgrade:performance.now()-start};
      const read=async(label,options)=>{
        const t=performance.now(),page=await store.page(options);
        timings[label]=performance.now()-t;
        return [page.total,page.items[0]?.id,page.items.at(-1)?.id];
      };
      const filter={query:'sample 45'};
      const first=await read('first',{}),match=await read('filter',filter),before=scans;
      const second=await read('second',{...filter,offset:20}),extra=scans-before;
      const old=await store.get('r4599');
      const other=createBrowserPineStore(personalDatabase);
      await other.update('r4599',row=>({...row,run:{...row.run,request:{...row.run.request,script_name:'Other'}}}));
      const renamed=await read('renamed',filter);
      await other.remove(['r4598']);
      const removed=await read('removed',filter);
      await other.restore({...old,run:{...old.run,id:'copy'}});
      const restored=await read('restored',filter);
      const boundary=await read('boundary',{status:'completed',offset:900,limit:10});
      return {version:db.version,first,match,before,extra,second,roi:old.result.roi,source:old.run.request.source.length,
        renamed,removed,restored,boundary,timings};
    `)
    const {timings,...data}=result
    console.log('Pine v8 upgrade and 5000-run pages (ms)',timings)
    assert.deepEqual(data,{version:10,first:[5000,'r4999','r4980'],match:[111,'r4599','r4580'],before:3,extra:0,
      second:[111,'r4579','r4560'],roi:4599,source:1500,renamed:[110,'r4598','r4579'],removed:[109,'r4597','r4578'],
      restored:[110,'copy','r4579'],boundary:[5000,'r4099','r4090']})
  }finally{await page.close()}
})

test('Pine history pages, filters and atomically deletes finished results through its real management UI',options,async()=>{
  const instance=await browser(),page=await instance.page(await instance.context())
  try{
    const result=await page.evaluate(`
      const {createApp,h,ref,nextTick}=await import('/test/helpers/vuePage.ts');
      const {default:i18n}=await import('/src/i18n/index.ts');i18n.global.locale.value='en';
      const {browserPineStore:store}=await import('/src/modules/personal/browserStore.ts');
      const {browserPineRuns:api}=await import('/src/modules/chartWorkspace/browserPineRuns.ts');
      const {personalTransaction,idbValue}=await import('/src/modules/personal/browserDatabase.ts');
      const now=Date.now(),request={script_id:'history',script_version:1,symbol:'binance:spot:BTCUSDT',timeframe:'1h',start:0,end:3600000,inputs:{},props:{}};
      for(let index=0;index<45;index++){
        const run={id:'history-'+index,status:'completed',created_at:now-index,recording:'report',summary:{},provenance:{},request:{...request,script_name:index%2?'Alpha':'Beta'}};
        await store.update(run.id,()=>({run}),{equity:[{time:1000,equity:100}],trades:[{profit:index}]});
      }
      const first=await api.runPage({offset:20,limit:20});
      const busy={id:'busy',status:'running',created_at:now+100000,recording:'report',summary:{},provenance:{},request};
      await store.update('busy',()=>({run:busy}));
      let blocked=false;try{await store.remove(['history-0','busy'])}catch{blocked=true}
      if(!blocked||!await store.get('history-0'))throw Error('Mixed batch was not atomic');
      const removed=await api.removeRuns(['history-0','history-1']);
      const keys=await personalTransaction(['pine-rows'],'readonly',tx=>idbValue(tx.objectStore('pine-rows').getAllKeys()));
      if(keys.some(key=>['history-0','history-1'].includes(key[0])))throw Error('Orphaned report rows remained');
      const {default:History}=await import('/src/components/chartWorkspace/PineRunHistory.vue');
      const selected=ref(''),control=ref();
      const app=createApp({render:()=>h(History,{ref:control,selectedId:selected.value,'onUpdate:selectedId':id=>selected.value=id})}).use(i18n);app.mount('#app');
      window.confirm=()=>true;
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const readPage=chartApi.runPage;
      chartApi.runPage=async()=>{throw Error('History offline')};
      await control.value.refresh().catch(()=>{});await nextTick();
      document.querySelector('.pine-history-bar button').click();await nextTick();
      if(document.querySelector('.pine-history tbody tr'))throw Error('Failed history displayed as empty');
      chartApi.runPage=readPage;
      document.querySelector('.pine-history .app-request-error button').click();
      const deadline=performance.now()+5000;
      while(!document.querySelector('.pine-history tbody tr')){
        if(performance.now()>deadline)throw Error('Retry failed');await new Promise(requestAnimationFrame);
      }
      if(document.querySelector('.pine-history .app-request-error'))throw Error('History error remained after retry');
      const search=document.querySelector('input[type=search]');search.value='Alpha';search.dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('.pine-history-filters').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
      await nextTick();
      const wait=async fn=>{const end=performance.now()+6000;while(!fn()){if(performance.now()>end)throw Error(document.body.textContent);await new Promise(requestAnimationFrame)}await nextTick()};
      await wait(()=>document.querySelectorAll('.pine-history tbody tr').length===20&&!document.querySelector('.pine-history-panel').getAttribute('aria-busy').includes('true'));
      const all=document.querySelector('input[aria-label="Select finished runs on this page"]');all.click();await nextTick();
      const deletingButton=[...document.querySelectorAll('.pine-history-filters button')].find(node=>node.textContent.includes('Delete selected'));
      if(deletingButton.disabled||!deletingButton.textContent.includes('20'))throw Error('Page selection failed: '+JSON.stringify({header:all.outerHTML,checked:all.checked,disabled:all.disabled,loading:document.querySelector('.pine-history-panel').getAttribute('aria-busy'),button:deletingButton.outerHTML}));
      deletingButton.click();
      await wait(()=>document.querySelectorAll('.pine-history tbody tr').length===1);
      const remaining=await api.runPage({query:'Alpha'});app.unmount();
      return {firstTotal:first.total,firstLength:first.items.length,firstId:first.items[0].id,deleted:removed.deleted,filteredRemaining:remaining.total,busyKept:!!await store.get('busy')};
    `)
    assert.deepEqual(result,{firstTotal:45,firstLength:20,firstId:'history-20',deleted:2,filteredRemaining:1,busyKept:true})
  }finally{await page.close()}
})
