import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'
import { auditTableAlignment } from './helpers/tableAlignment.mjs'

let session
after(async()=>{await session?.close()})
const options={timeout:90_000,skip:!process.env.OPENTRADING_TEST_BROWSER||process.env.OPENTRADING_TEST_COLLECT==='1'}

for(const width of [1440,390])test(`workspace records, quotes and analysis columns align left at ${width}px`,options,async()=>{
  session??=await browserSession({publicSite:false})
  const page=await session.page(await session.context())
  try{
    await page.viewport(width,900)
    await page.evaluate(`
      const NativeWebSocket=WebSocket;window.books=[];
      window.WebSocket=function(url,...args){
        if(!String(url).includes('/order-book/stream'))return new NativeWebSocket(url,...args);
        const socket={readyState:0,close(){this.readyState=3;this.onclose?.()},send(){},snapshot(){this.onmessage?.({data:JSON.stringify({type:'snapshot',symbol:new URL(url).searchParams.get('symbol'),sequence:'1',received_at:Date.now(),levels:20,bids:[['100.99','1']],asks:[['101.01','2']]})})}};
        books.push(socket);queueMicrotask(()=>{socket.readyState=1;socket.onopen?.()});return socket;
      };for(const key of ['CONNECTING','OPEN','CLOSING','CLOSED'])WebSocket[key]=NativeWebSocket[key];
    `)
    assert.deepEqual(await mountWorkspace(page),[])
    await page.evaluate(`
      const p=setup.chart.paper;await p.place(1,'market',101);await p.close();
      setup.toggleTrading();await settle();
      document.querySelector('.cw-trading-controls').__vueParentComponent.setupState.tradesOpen=true;await settle();
    `)
    const trades=await auditTableAlignment(page,'.cw-trading-controls')
    assert.equal(trades.headers,6);assert.ok(trades.dataCells>=6);assert.deepEqual(trades.bad,[])
    await page.evaluate(`setup.toggleBook();await settle();books.at(-1).snapshot();await waitFor(()=>document.querySelectorAll('.cw-book-row').length===2);await settle()`)
    const book=await auditTableAlignment(page,'.cw-book'),watch=await auditTableAlignment(page,'.watch-rows')
    assert.equal(book.values,9);assert.ok(watch.dataCells>=12);assert.deepEqual(book.bad,[]);assert.deepEqual(watch.bad,[])
    await page.evaluate(`
      setup.bottomTab='editor';await settle();await waitFor(()=>document.querySelector('.pine-editor-shell'));
      document.querySelector('.pine-editor-shell').__vueParentComponent.setupState.profile={bars:100,evaluations:200,execution_ms:12,functions:[{name:'ta.ema',calls:100,total_ms:10,average_ms:.1}]};await settle();
    `)
    const profile=await auditTableAlignment(page,'.pine-profile-results')
    assert.equal(profile.headers,4);assert.equal(profile.dataCells,4);assert.deepEqual(profile.bad,[])
    assert.deepEqual(await page.evaluate('return errors'),[])
    await page.evaluate(`
      app.unmount();
      const {createApp,h}=await import('/test/helpers/vuePage.ts'),i18n=(await import('/src/i18n/index.ts')).default;
      const Analysis=(await import('/src/components/chartWorkspace/StrategyAnalysis.vue')).default;
      const Book=(await import('/src/components/chartWorkspace/BookFillDetails.vue')).default;
      const stats={net_profit:12,trades:2,win_rate:50};
      const analysis={currency:'USDT',time_zone:'Asia/Shanghai',all:stats,long:stats,short:stats,monthly:[{month:'2026-12',return_percent:1,end_equity:10012,net_profit:12,drawdown_percent:.1,trades:2}],distribution:[{from:-10,to:10,count:2}],entry_hours:[{hour:9,...stats}],entry_weekdays:Array.from({length:7},(_,weekday)=>({weekday,...stats}))};
      const book={observedAt:Date.now(),levels:[{price:101,quantity:1},{price:101.01,quantity:.25}]};
      window.app=createApp({render:()=>h('section',[h(Analysis,{analysis}),h(Book,{book})])}).use(i18n);app.mount('#app');await settle();document.querySelector('.paper-book-fill').open=true;await settle();
    `)
    for(let view=0;view<4;view++){
      await page.evaluate(`document.querySelectorAll('.strategy-analysis nav button')[input].click();await settle()`,view)
      const alignment=await auditTableAlignment(page)
      assert.ok(alignment.dataCells>=4);assert.deepEqual(alignment.bad,[],`analysis view ${view}`)
    }
  }finally{await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})
