import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout: 45_000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER }
const mount = `
  const { createApp, h } = await import('/test/helpers/vuePage.ts');
  const { useDesktopAlertNotifications } = await import('/src/modules/research/useDesktopAlertNotifications.ts');
  const { researchApi } = await import('/src/modules/research/api.ts');
  window.delivered = []; window.reads = 0;
  window.addEventListener('opentrading:alert-triggered', event => delivered.push(event.detail.id));
  const list = researchApi.listEvents;
  researchApi.listEvents = async (...args) => { const page = await list(...args); reads++; return page };
  window.app = createApp({ setup() { useDesktopAlertNotifications(); return () => h('div') } }); app.mount('#app');
  const deadline = performance.now() + 5000;
  while (!reads) { if (performance.now() > deadline) throw new Error('Notification poll did not start'); await new Promise(requestAnimationFrame) }
  await navigator.locks.request('opentrading:alert-delivery', () => {});
`;

test('notification delivery drains more than one batch and stays deduplicated after reopening', options, async () => {
  session = await browserSession()
  const context = await session.context()
  let page = await session.page(context)
  await page.command('Page.bringToFront')
  const first = await page.evaluate(`
    const { createBrowserResearchApi, evaluateBrowserAlerts } = await import('/src/modules/research/browserResearch.ts');
    const api = createBrowserResearchApi({});
    for (let i = 0; i < 605; i++) await api.createAlert({ symbol: 'BTC/USDT', name: 'Backlog ' + i,
      metric: 'price', operator: 'gt', threshold: 100, notificationChannels: ['in_app'], configuration: { once: true } });
    const original = window.fetch;
    window.fetch = (url, init) => String(url).includes('/observations?')
      ? Promise.resolve(new Response(JSON.stringify({ 'BINANCE:SPOT:BTC/USDT': { price: 200 } }))) : original(url, init);
    const produced = await evaluateBrowserAlerts();
    if (produced.triggeredCount !== 605) throw new Error('Trigger fixture is incomplete');
    ${mount}
    // One poll is bounded; further focus polls must eventually reach the tail.
    for (let i = 0; i < 3; i++) { window.dispatchEvent(new Event('focus')); await navigator.locks.request('opentrading:alert-delivery', () => {}); await new Promise(requestAnimationFrame) }
    app.unmount();
    return { delivered: delivered.length, unique: new Set(delivered).size, pending: (await api.listEvents('alert_triggered', true, 500)).total };
  `)
  assert.deepEqual(first, { delivered: 605, unique: 605, pending: 605 })
  await page.close()
  page = await session.page(context)
  await page.command('Page.bringToFront')
  const reopened = await page.evaluate(`
    ${mount}
    for (let i = 0; i < 3; i++) { window.dispatchEvent(new Event('focus')); await navigator.locks.request('opentrading:alert-delivery', () => {}); await new Promise(requestAnimationFrame) }
    app.unmount(); return delivered.length;
  `)
  assert.equal(reopened, 0)
  await page.close()
})

for (const failure of ['state', 'delivered', 'commit']) {
  test(`notifications still deliver once when receipt ${failure} storage fails`, options, async () => {
    session ??= await browserSession()
    const page = await session.page(await session.context())
    try {
      const result = await page.evaluate(`
        const { browserNotificationStore } = await import('/src/modules/personal/browserStore.ts');
        browserNotificationStore[input] = async () => { throw new DOMException('Storage is full', 'QuotaExceededError') };
        const { researchApi: api } = await import('/src/modules/research/api.ts');
        api.listEvents = async () => ({ items: [{ id: 'storage-fallback', entityType: 'alert', entityId: 'storage-rule',
          symbol: 'BTC/USDT', kind: 'alert_triggered', title: 'Stored alert', body: '', occurredAt: new Date().toISOString(),
          createdAt: new Date().toISOString(), payload: { notificationChannels: ['in_app'] } }], total: 1, nextCursor: null });
        ${mount}
        for (let i = 0; i < 2; i++) {
          window.dispatchEvent(new Event('focus'));
          await navigator.locks.request('opentrading:alert-delivery', () => {});
        }
        app.unmount();
        return delivered;
      `, failure)
      assert.deepEqual(result, ['storage-fallback'])
    } finally { await page.close() }
  })
}

test('saved notifications deliver while an unrelated market evaluation is waiting or fails', options, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    const result = await page.evaluate(`
      const {researchApi:api}=await import('/src/modules/research/api.ts');
      const {evaluateBrowserAlerts}=await import('/src/modules/research/browserResearch.ts');
      const rule={symbol:'BTC/USDT',name:'Stored',metric:'price',operator:'gt',threshold:100,notificationChannels:['in_app'],configuration:{once:true}};
      await api.createAlert(rule);
      window.fetch=async()=>new Response(JSON.stringify({'BINANCE:SPOT:BTC/USDT':{price:200}}));
      await evaluateBrowserAlerts();
      await api.createAlert({...rule,name:'Still checking',configuration:{once:false}});
      let finish,requested=false;
      window.fetch=()=>{requested=true;return new Promise(resolve=>{finish=()=>resolve(new Response(JSON.stringify({detail:'Offline'}),{status:503}))})};
      const {createApp,h}=await import('/test/helpers/vuePage.ts');
      const {useDesktopAlertNotifications}=await import('/src/modules/research/useDesktopAlertNotifications.ts');
      const delivered=[];window.addEventListener('opentrading:alert-triggered',event=>delivered.push(event.detail.id));
      const app=createApp({setup(){useDesktopAlertNotifications();return()=>h('div')}});app.mount('#app');
      const deadline=performance.now()+1500;
      while((!requested||!delivered.length)&&performance.now()<deadline)await new Promise(requestAnimationFrame);
      const pending=delivered.length;finish();await navigator.locks.request('opentrading:alert-delivery',()=>{});
      window.fetch=async()=>new Response(JSON.stringify({detail:'Offline'}),{status:503});
      window.dispatchEvent(new Event('focus'));await navigator.locks.request('opentrading:alert-delivery',()=>{});
      app.unmount();return {pending,delivered:delivered.length,unique:new Set(delivered).size};
    `)
    assert.deepEqual(result, { pending: 1, delivered: 1, unique: 1 })
  } finally { await page.close() }
})

test('idle browser alerts reconcile each minute without rapid polls or repeated receipt writes', options, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    const result = await page.evaluate(`
      const intervals=new Map(),set=window.setInterval.bind(window),clear=window.clearInterval.bind(window);
      let seq=0;
      window.setInterval=(fn,ms,...args)=>{
        if(![1000,3000,30000,60000].includes(ms))return set(fn,ms,...args);
        intervals.set(--seq,{ms,run:()=>fn(...args)});return seq;
      };
      window.clearInterval=id=>{if(!intervals.delete(id))clear(id)};
      ${mount}
      const get=IDBIndex.prototype.getAll,put=IDBObjectStore.prototype.put;
      let rules=0,writes=0;
      IDBIndex.prototype.getAll=function(...args){if(this.name==='enabled')rules++;return get.apply(this,args)};
      IDBObjectStore.prototype.put=function(...args){writes++;return put.apply(this,args)};
      const schedule=[...intervals.values()].map(record=>record.ms);
      const samples=[],initial=reads;
      for(let second=1;second<=120;second++){
        for(const {ms,run} of intervals.values())if((second*1000)%ms===0)run();
        if(second%60===0){
          await navigator.locks.request('opentrading:alert-delivery',()=>{});
          samples.push([reads-initial,rules,writes]);
        }
      }
      const {backgroundMonitoringEnabled}=await import('/src/modules/research/webPush.ts');
      const monitorCount=()=>[...intervals.values()].filter(record=>record.ms===30000).length;
      backgroundMonitoringEnabled.value=true;
      const enabled=monitorCount();
      backgroundMonitoringEnabled.value=false;
      const disabled=monitorCount();
      backgroundMonitoringEnabled.value=true;
      app.unmount();
      return {schedule,samples,enabled,disabled,remaining:intervals.size};
    `)
    assert.deepEqual(result,{schedule:[60000],samples:[[1,1,0],[2,2,0]],enabled:1,disabled:0,remaining:0})
  } finally { await page.close() }
})
