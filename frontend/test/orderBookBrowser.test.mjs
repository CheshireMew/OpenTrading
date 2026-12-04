import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

let session
after(async()=>{await session?.close()})
const options={timeout:45000,skip:!process.env.OPENTRADING_TEST_BROWSER||process.env.OPENTRADING_TEST_COLLECT==='1'}
async function pageAt(){session??=await browserSession();return session.page(await session.context())}
async function installBooks(page){
  await page.evaluate(`
    window.bookSockets=[];const NativeWebSocket=WebSocket;
    window.WebSocket=function(url,...args){
      if(!String(url).includes('/order-book/stream'))return new NativeWebSocket(url,...args);
      const stream={url:String(url),readyState:0,close(){if(this.readyState===3)return;this.readyState=3;this.onclose?.({})},send(){},snapshot(sequence='1'){
        this.onmessage?.({data:JSON.stringify({type:'snapshot',symbol:new URL(this.url).searchParams.get('symbol'),sequence,received_at:Date.now(),levels:20,bids:[['99.99','2'],['99.98','3']],asks:[['100.01','1'],['100.02','4']]})});
      }};bookSockets.push(stream);queueMicrotask(()=>{stream.readyState=1;stream.onopen?.()});return stream;
    };for(const key of ['CONNECTING','OPEN','CLOSING','CLOSED'])WebSocket[key]=NativeWebSocket[key];
  `)
}

test('book UI groups actual levels and quantities, clears replay and unsupported states, and releases hidden subscriptions',options,async()=>{
  const page=await pageAt()
  try{
    await installBooks(page)
    const scenario=async()=>{
      const {createApp,h,reactive,nextTick}=await import('/test/helpers/vuePage.ts')
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN'
      const {default:Book}=await import('/src/components/chartWorkspace/WorkspaceOrderBook.vue')
      await import('/src/style.css')
      const info={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'TEST/USDT',exchange:'binance',market:'spot',currency:'USDT',metadata:{mintick:0.01,basecurrency:'TEST'}}
      const props=reactive({symbol:info,active:false,replay:false})
      const app=createApp({render:()=>h(Book,props)}).use(i18n);app.mount('#app')
      const settle=async()=>{await nextTick();await new Promise(requestAnimationFrame)}
      try{
        await settle();const idle=bookSockets.length
        props.active=true;await settle();bookSockets[0].snapshot();await settle()
        const first={rows:document.querySelectorAll('.cw-book-row').length,bid:document.querySelector('.cw-book-bid').textContent,spread:document.querySelector('.cw-book-spread').textContent}
        const grouping=document.querySelector('.cw-book-controls select');grouping.value='5';grouping.dispatchEvent(new Event('change',{bubbles:true}));await settle()
        const grouped={rows:document.querySelectorAll('.cw-book-row').length,ask:document.querySelector('.cw-book-ask').textContent,bid:document.querySelector('.cw-book-bid').textContent}
        const amount=document.querySelectorAll('.cw-book-controls select')[1];amount.selectedIndex=1;amount.dispatchEvent(new Event('change',{bubbles:true}));await settle()
        const total=document.querySelector('.cw-book-ask').textContent
        props.replay=true;await settle();const replay={rows:document.querySelectorAll('.cw-book-row').length,text:document.querySelector('[role=status]').textContent,closed:bookSockets[0].readyState===3}
        props.replay=false;props.symbol={...info,id:'yahoo:fx:EURUSD',exchange:'yahoo',market:'fx'};await settle()
        const unsupported={count:bookSockets.length,text:document.querySelector('[role=status]').textContent}
        props.symbol=info;await settle();bookSockets[1].snapshot();await settle();props.active=false;await settle()
        const hidden={closed:bookSockets[1].readyState===3,rows:document.querySelectorAll('.cw-book-row').length}
        return {idle,first,grouped,total,replay,unsupported,hidden}
      }finally{app.unmount()}
    }
    const result=await page.evaluate('return ('+scenario.toString()+')()')
    assert.equal(result.idle,0);assert.equal(result.first.rows,4);assert.ok(result.first.bid.includes('99.99'))
    assert.equal(result.grouped.rows,2);assert.ok(result.grouped.ask.includes('100.05'));assert.ok(result.grouped.bid.includes('99.95'))
    assert.ok(result.total.includes('500.09'),JSON.stringify(result))
    assert.equal(result.replay.rows,0);assert.equal(result.replay.closed,true);assert.ok(result.replay.text.includes('历史回放'))
    assert.equal(result.unsupported.count,1);assert.ok(result.unsupported.text.includes('Binance'))
    assert.deepEqual(result.hidden,{closed:true,rows:0})
  }finally{await page.close()}
})

test('workspace book follows the active symbol and watchlist switching closes the previous socket',options,async()=>{
  const page=await pageAt()
  try{
    await installBooks(page);assert.deepEqual(await mountWorkspace(page),[])
    const scenario=async()=>{
      const initial=bookSockets.length
      if(!setup.watchlistVisible){document.querySelector('.cw-sidebar-toggle').click();await settle()}
      document.querySelectorAll('.cw-sidebar-views button')[1].click();await settle()
      bookSockets[0].snapshot();await settle()
      const shown=document.querySelectorAll('.cw-book-row').length
      await setup.chart.selectSymbol(catalog[1].id);await settle()
      const switched={oldClosed:bookSockets[0].readyState===3,url:bookSockets[1].url,rows:document.querySelectorAll('.cw-book-row').length,title:document.querySelector('.cw-book header').textContent}
      bookSockets[0].snapshot('999');await settle()
      const staleRows=document.querySelectorAll('.cw-book-row').length
      bookSockets[1].snapshot();await settle()
      const newRows=document.querySelectorAll('.cw-book-row').length
      document.querySelectorAll('.cw-sidebar-views button')[0].click();await settle()
      const result={initial,shown,switched,staleRows,newRows,closed:bookSockets[1].readyState===3,remaining:!!document.querySelector('.cw-book'),errors}
      app.unmount();return result
    }
    const result=await page.evaluate('return ('+scenario.toString()+')()')
    assert.equal(result.initial,0);assert.equal(result.shown,4);assert.equal(result.switched.oldClosed,true)
    assert.ok(result.switched.url.includes('ETHUSDT'));assert.equal(result.switched.rows,0);assert.ok(result.switched.title.includes('ETH'))
    assert.equal(result.staleRows,0);assert.equal(result.newRows,4);assert.equal(result.closed,true);assert.equal(result.remaining,false);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
