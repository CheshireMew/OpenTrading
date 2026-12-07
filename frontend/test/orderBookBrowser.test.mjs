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
      const stream={url:String(url),readyState:0,close(){if(this.readyState===3)return;this.readyState=3;this.onclose?.({})},send(){},snapshot(sequence='1',count=2){
        this.onmessage?.({data:JSON.stringify({type:'snapshot',symbol:new URL(this.url).searchParams.get('symbol'),sequence,received_at:Date.now(),levels:20,
          bids:Array.from({length:count},(_,index)=>[(99.99-index*.01).toFixed(2),String(index+2)]),asks:Array.from({length:count},(_,index)=>[(100.01+index*.01).toFixed(2),String(index*3+1)])})});
      }};bookSockets.push(stream);queueMicrotask(()=>{stream.readyState=1;stream.onopen?.()});return stream;
    };for(const key of ['CONNECTING','OPEN','CLOSING','CLOSED'])WebSocket[key]=NativeWebSocket[key];
  `)
}

test('book UI groups actual levels and quantities, clears replay and unsupported states, and retains a paused ladder after releasing its subscription',options,async()=>{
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
    assert.deepEqual(result.hidden,{closed:true,rows:2})
  }finally{await page.close()}
})

test('stacked watchlist and book follow the active chart, keep best levels visible, and release hidden subscriptions',options,async()=>{
  const page=await pageAt()
  try{
    await page.viewport(1440,900)
    await installBooks(page);assert.deepEqual(await mountWorkspace(page),[])
    const scenario=async()=>{
      const idle=bookSockets.length,book=document.querySelector('.cw-book')
      const initiallyHidden=!book.checkVisibility()&&document.querySelector('.cw-book-toggle').getAttribute('aria-pressed')==='false'
      document.querySelector('.cw-book-toggle').click();await settle()
      const initial=bookSockets.length
      const first=bookSockets.at(-1),firstCell=workspace.active
      first.snapshot('1',20);await settle()
      const shown=document.querySelectorAll('.cw-book-row').length
      const bounds=selector=>document.querySelector(selector).getBoundingClientRect()
      const watch=bounds('.cw-sidebar > .watch-panel'),bookBounds=bounds('.cw-sidebar > .cw-book'),current=bounds('.cw-book-current')
      const layout={stacked:watch.height>100&&bookBounds.height>100&&watch.bottom<=bookBounds.top+1,
        contained:bookBounds.bottom<=bounds('.cw-sidebar').bottom+1,
        tabs:document.querySelectorAll('.cw-sidebar-views').length,cards:document.querySelectorAll('.watch-instrument').length,
        bestAsk:Math.abs(bounds('.cw-book-ask').bottom-current.top)<1,bestBid:Math.abs(bounds('.cw-book-bid').top-current.bottom)<1,
        price:document.querySelector('.cw-book-last').textContent.trim()}
      document.querySelector('.cw-book-asks').scrollTop=-1000;document.querySelector('.cw-book-bids').scrollTop=1000;await settle()
      layout.priceStayed=Math.abs(bounds('.cw-book-current').top-current.top)<1
      document.querySelector('.cw-symbol-details > summary').click()
      await waitFor(()=>document.querySelector('.cw-instrument-details').matches(':popover-open'));await settle()
      const details={text:document.querySelector('.cw-instrument-details').textContent,
        visible:bounds('.cw-instrument-details').top>=0&&bounds('.cw-instrument-details').bottom<=innerHeight}
      await setup.chart.setLayout('2h')
      const secondCell=workspace.cells().find(cell=>cell.id!==firstCell.id);workspace.setActiveCell(secondCell.id)
      await setup.chart.selectSymbol(catalog[1].id);await settle()
      const second=bookSockets.at(-1)
      const switched={oldClosed:first.readyState===3,url:second.url,rows:document.querySelectorAll('.cw-book-row').length,
        title:document.querySelector('.cw-book header').textContent,detailsClosed:!document.querySelector('.cw-symbol-details').open&&!document.querySelector('.cw-instrument-details').matches(':popover-open')}
      first.snapshot('999');await settle()
      const staleRows=document.querySelectorAll('.cw-book-row').length
      second.snapshot();await settle()
      const newRows=document.querySelectorAll('.cw-book-row').length
      workspace.setActiveCell(firstCell.id);await settle()
      const third=bookSockets.at(-1),reactivated={oldClosed:second.readyState===3,url:third.url,rows:document.querySelectorAll('.cw-book-row').length}
      third.snapshot();await settle()
      document.querySelector('.cw-symbol-details > summary').click()
      await waitFor(()=>document.querySelector('.cw-instrument-details').matches(':popover-open'))
      document.querySelector('.watch-close').click();await settle()
      const hidden={closed:third.readyState===3,rows:document.querySelectorAll('.cw-book-row').length,
        sidebar:getComputedStyle(document.querySelector('.cw-sidebar')).display,detailsClosed:!document.querySelector('.cw-instrument-details').matches(':popover-open')}
      document.querySelector('.cw-sidebar-toggle').click();await settle()
      const reopened={newSocket:bookSockets.at(-1)!==third,url:bookSockets.at(-1).url}
      app.unmount()
      return {idle,initiallyHidden,initial,shown,layout,details,switched,staleRows,newRows,reactivated,hidden,reopened,released:bookSockets.every(socket=>socket.readyState===3),errors}
    }
    const result=await page.evaluate('return ('+scenario.toString()+')()')
    assert.equal(result.idle,0);assert.equal(result.initiallyHidden,true);assert.equal(result.initial,1);assert.equal(result.shown,40);assert.equal(result.switched.oldClosed,true)
    assert.deepEqual(result.layout,{stacked:true,contained:true,tabs:0,cards:0,bestAsk:true,bestBid:true,price:'101',priceStayed:true})
    assert.match(result.details.text,/BTC\/USDT/);assert.match(result.details.text,/最小报价变动/);assert.equal(result.details.visible,true)
    assert.ok(result.switched.url.includes('ETHUSDT'));assert.equal(result.switched.rows,0);assert.ok(result.switched.title.includes('ETH'))
    assert.equal(result.switched.detailsClosed,true);assert.equal(result.staleRows,0);assert.equal(result.newRows,4)
    assert.equal(result.reactivated.oldClosed,true);assert.ok(result.reactivated.url.includes('BTCUSDT'));assert.equal(result.reactivated.rows,40)
    assert.deepEqual(result.hidden,{closed:true,rows:4,sidebar:'none',detailsClosed:true})
    assert.equal(result.reopened.newSocket,true);assert.ok(result.reopened.url.includes('BTCUSDT'));assert.equal(result.released,true);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('rapid price changes update fixed rank slots once per second without scrolling and retain the last snapshot after closing the book',options,async()=>{
  const page=await pageAt()
  try{
    await page.viewport(520,720);await installBooks(page)
    const result=await page.evaluate(`
      const {createApp,h,reactive,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      const {default:Book}=await import('/src/components/chartWorkspace/WorkspaceOrderBook.vue');await import('/src/style.css');
      const info={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'TEST/USDT',exchange:'binance',market:'spot',currency:'USDT',metadata:{mintick:.01,basecurrency:'TEST'}};
      const props=reactive({symbol:info,active:true,replay:false,price:100});
      document.querySelector('#app').style.cssText='height:500px;width:360px;display:flex';
      const app=createApp({render:()=>h(Book,props)}).use(i18n);app.mount('#app');
      const settle=async()=>{await nextTick();await new Promise(requestAnimationFrame)};
      const send=index=>bookSockets[0].onmessage({data:JSON.stringify({type:'snapshot',symbol:info.id,sequence:String(index+1),received_at:Date.now(),levels:20,
        bids:Array.from({length:20},(_,level)=>[(100+index*.01-level*.01).toFixed(2),'2']),asks:Array.from({length:20},(_,level)=>[(100.02+index*.01+level*.01).toFixed(2),'3'])})});
      try{
        send(0);await settle();const bids=document.querySelector('.cw-book-bids'),asks=document.querySelector('.cw-book-asks');
        bids.scrollTop=69;asks.scrollTop=-69;await settle();const start={bids:bids.scrollTop,asks:asks.scrollTop};
        let updates=0,priceUpdates=0,replaced=0,previous=bids.firstElementChild,price=previous.firstElementChild.textContent,current=document.querySelector('.cw-book-last').textContent;
        const scroll=[];
        for(let index=1;index<=16;index++){
          send(index);props.price=100+index*.01;await settle();await new Promise(resolve=>setTimeout(resolve,50));await settle();
          const next=bids.firstElementChild,nextPrice=next.firstElementChild.textContent;
          if(nextPrice!==price)updates++;if(next!==previous)replaced++;
          const last=document.querySelector('.cw-book-last').textContent;if(last!==current)priceUpdates++;current=last;
          previous=next;price=nextPrice;scroll.push({bids:bids.scrollTop,asks:asks.scrollTop});
        }
        await new Promise(resolve=>setTimeout(resolve,1100));await settle();
        const finalPrice=bids.firstElementChild.firstElementChild.textContent;
        send(17);props.active=false;await settle();await new Promise(resolve=>setTimeout(resolve,1100));await settle();
        return {updates,priceUpdates,replaced,start,scroll,finalPrice,current:document.querySelector('.cw-book-last').textContent,rows:document.querySelectorAll('.cw-book-row').length,closed:bookSockets[0].readyState===3};
      }finally{app.unmount()}
    `)
    assert.ok(result.updates>=1&&result.updates<=3,JSON.stringify(result));assert.equal(result.replaced,0)
    assert.ok(result.priceUpdates>=1&&result.priceUpdates<=3,JSON.stringify(result));assert.equal(result.current,'100.16')
    assert.ok(result.scroll.every(row=>Math.abs(row.bids-result.start.bids)<1&&Math.abs(row.asks-result.start.asks)<1),JSON.stringify(result))
    assert.equal(result.finalPrice,'100.16');assert.equal(result.rows,40);assert.equal(result.closed,true)
  }finally{await page.close()}
})

test('backgrounding, reconnecting and returning to a cached chart keep its ladder visible and reveal the latest snapshot immediately',options,async()=>{
  const page=await pageAt()
  try{
    await page.viewport(520,720);await installBooks(page)
    await page.evaluate(`
      const {createApp,h,reactive,ref,KeepAlive,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      const Book=(await import('/src/components/chartWorkspace/WorkspaceOrderBook.vue')).default;await import('/src/style.css');
      window.hiddenBook=false;Object.defineProperty(document,'hidden',{configurable:true,get:()=>hiddenBook});
      window.bookInfo={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',currency:'USDT',metadata:{mintick:.01,basecurrency:'BTC'}};
      window.bookProps=reactive({symbol:bookInfo,price:100,change:1,active:true,replay:false});window.showBook=ref(true);
      const Other={render:()=>h('div','Other page')};
      document.querySelector('#app').style.cssText='height:600px;width:360px;display:flex';
      window.app=createApp({render:()=>h(KeepAlive,null,{default:()=>showBook.value?h(Book,bookProps):h(Other)})}).use(i18n);app.mount('#app');
      window.settle=async()=>{await nextTick();await new Promise(requestAnimationFrame)};
      window.wait=async check=>{const end=performance.now()+5000;while(!check()){if(performance.now()>end)throw Error('Book did not settle '+check);await new Promise(resolve=>setTimeout(resolve,20))}};
      window.sendBook=(sequence,bid,stream=bookSockets.at(-1))=>stream.onmessage({data:JSON.stringify({type:'snapshot',symbol:new URL(stream.url).searchParams.get('symbol'),sequence:String(sequence),received_at:Date.now(),levels:20,bids:[[bid.toFixed(2),'2']],asks:[[(bid+.02).toFixed(2),'3']]})});
      window.hideBookTab=value=>{hiddenBook=value;document.dispatchEvent(new Event('visibilitychange'))};
      window.readBook=()=>({bid:document.querySelector('.cw-book-bid')?.firstElementChild.textContent,price:document.querySelector('.cw-book-last')?.textContent,
        rows:document.querySelectorAll('.cw-book-row').length,blocked:!!document.querySelector('.cw-book-status'),status:document.querySelector('.cw-book-connection')?.textContent,time:document.querySelector('.cw-book time')?.textContent,sockets:bookSockets.length});
      await settle();sendBook(100,100);await settle();window.originalLadder=document.querySelector('.cw-book-ladder');
    `)
    const initial=await page.evaluate('return readBook()')
    assert.equal(initial.bid,'100');assert.equal(initial.rows,2);assert.equal(initial.blocked,false)
    const resumed=await page.evaluate(`
      hideBookTab(true);await settle();sendBook(101,101);bookProps.price=101;
      sendBook(102,102);bookProps.price=102.5;await settle();await new Promise(resolve=>setTimeout(resolve,1100));await settle();
      const background=readBook(),alive=bookSockets[0].readyState===1;
      hideBookTab(false);await settle();return {background,alive,visible:readBook(),same:document.querySelector('.cw-book-ladder')===originalLadder};
    `)
    assert.equal(resumed.background.bid,'100');assert.equal(resumed.background.price,'100');assert.equal(resumed.background.time,initial.time)
    assert.equal(resumed.alive,true);assert.equal(resumed.background.sockets,1);assert.equal(resumed.visible.sockets,1)
    assert.equal(resumed.visible.bid,'102');assert.equal(resumed.visible.price,'102.5');assert.equal(resumed.visible.blocked,false);assert.equal(resumed.visible.status,'');assert.equal(resumed.same,true)
    const disconnected=await page.evaluate(`
      const time=readBook().time;bookSockets[0].close();await settle();const offline=readBook();
      await wait(()=>bookSockets.length===2);await settle();const reconnecting=readBook();
      sendBook(1,103);await settle();return {time,offline,reconnecting,fresh:readBook(),same:document.querySelector('.cw-book-ladder')===originalLadder};
    `)
    assert.equal(disconnected.offline.bid,'102');assert.equal(disconnected.offline.time,disconnected.time);assert.match(disconnected.offline.status,/重连/)
    assert.equal(disconnected.offline.blocked,false);assert.equal(disconnected.reconnecting.blocked,false);assert.equal(disconnected.reconnecting.bid,'102')
    assert.equal(disconnected.fresh.bid,'103');assert.equal(disconnected.fresh.status,'');assert.equal(disconnected.same,true)
    const cached=await page.evaluate(`
      document.querySelector('.cw-book').__vueParentComponent.setupState.clock=Date.now()+6000;await settle();const stale=readBook();
      bookProps.symbol={...bookInfo,id:'binance:spot:ETHUSDT',symbol:'ETHUSDT',name:'ETH/USDT'};await settle();const other=readBook();sendBook(1,200);await settle();
      bookProps.symbol=bookInfo;await settle();const previous=readBook();sendBook(1,104);await settle();
      showBook.value=false;await settle();const closed=bookSockets.at(-1).readyState===3;
      showBook.value=true;await settle();const returning=readBook();sendBook(1,105);await settle();
      const fresh=readBook();app.unmount();return {stale,other,previous,closed,returning,fresh,released:bookSockets.every(socket=>socket.readyState===3)};
    `)
    assert.equal(cached.stale.bid,'103');assert.equal(cached.stale.blocked,false);assert.match(cached.stale.status,/过期/)
    assert.equal(cached.other.rows,0);assert.equal(cached.other.blocked,true,'an unseen instrument must not inherit the old instrument book')
    assert.equal(cached.previous.bid,'103');assert.equal(cached.previous.blocked,false)
    assert.equal(cached.closed,true);assert.equal(cached.returning.bid,'104');assert.equal(cached.returning.blocked,false);assert.equal(cached.fresh.bid,'105');assert.equal(cached.released,true)
  }finally{await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('book refresh choices change live pacing without reconnecting and remember the last choice across navigation and full reloads',options,async()=>{
  const page=await pageAt()
  const mount=`
    const {createApp,h,reactive,ref,KeepAlive,nextTick}=await import('/test/helpers/vuePage.ts');
    const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
    const Book=(await import('/src/components/chartWorkspace/WorkspaceOrderBook.vue')).default;await import('/src/style.css');
    const info={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',currency:'USDT',metadata:{mintick:.01,basecurrency:'BTC'}};
    window.bookProps=reactive({symbol:info,price:100,change:1,active:true,replay:false});window.showBook=ref(true);
    const Other={render:()=>h('div','Other page')};
    document.querySelector('#app').style.cssText='height:600px;width:320px;display:flex';
    window.app=createApp({render:()=>h(KeepAlive,null,{default:()=>showBook.value?h(Book,bookProps):h(Other)})}).use(i18n);app.mount('#app');
    window.settle=async()=>{await nextTick();await new Promise(requestAnimationFrame)};
    window.wait=async check=>{const end=performance.now()+5000;while(!check()){if(performance.now()>end)throw Error('Book refresh did not settle '+check);await new Promise(resolve=>setTimeout(resolve,20))}};
    window.chooseInterval=value=>{const select=document.querySelector('.cw-book-refresh select');select.value=String(value);select.dispatchEvent(new Event('change',{bubbles:true}))};
    window.sendBook=(sequence,bid)=>{const stream=bookSockets.at(-1);stream.onmessage({data:JSON.stringify({type:'snapshot',symbol:new URL(stream.url).searchParams.get('symbol'),sequence:String(sequence),received_at:Date.now(),levels:20,bids:[[bid.toFixed(2),'2']],asks:[[(bid+.02).toFixed(2),'3']]})})};
    window.readBook=()=>({interval:document.querySelector('.cw-book-refresh select').value,bid:document.querySelector('.cw-book-bid')?.firstElementChild.textContent,price:document.querySelector('.cw-book-last')?.textContent,sockets:bookSockets.length});
    await settle();sendBook(1,100);await settle();
  `
  try{
    await page.viewport(390,720);await installBooks(page);await page.evaluate(mount)
    const initial=await page.evaluate(`return {...readBook(),choices:[...document.querySelector('.cw-book-refresh select').options].map(option=>[option.value,option.textContent])}`)
    assert.equal(initial.interval,'1000');assert.deepEqual(initial.choices,[['500','0.5 秒'],['1000','1 秒'],['2000','2 秒']])
    const pacing=await page.evaluate(`
      chooseInterval(500);await settle();sendBook(2,102);bookProps.price=102;await settle();const fastPending=readBook();
      await wait(()=>readBook().bid==='102'&&readBook().price==='102');const fast=readBook();
      chooseInterval(2000);await settle();sendBook(3,103);bookProps.price=103;
      await new Promise(resolve=>setTimeout(resolve,750));await settle();const slowPending=readBook();
      sendBook(4,104);bookProps.price=104;await wait(()=>readBook().bid==='104'&&readBook().price==='104');
      return {fastPending,fast,slowPending,slow:readBook()};
    `)
    assert.equal(pacing.fastPending.bid,'100');assert.equal(pacing.fastPending.price,'100')
    assert.equal(pacing.fast.interval,'500');assert.equal(pacing.fast.sockets,1)
    assert.equal(pacing.slowPending.bid,'102');assert.equal(pacing.slowPending.price,'102')
    assert.equal(pacing.slow.interval,'2000');assert.equal(pacing.slow.sockets,1)
    const navigation=await page.evaluate(`
      showBook.value=false;await settle();showBook.value=true;await settle();const returning=readBook();
      bookProps.symbol={...bookProps.symbol,id:'binance:spot:ETHUSDT',symbol:'ETHUSDT',name:'ETH/USDT'};await settle();sendBook(1,200);await settle();
      const switched=readBook(),bounds=[];
      for(const language of ['zh-CN','en']){
        const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value=language;await settle();
        const parent=document.querySelector('.cw-book-controls').getBoundingClientRect();
        bounds.push({language,contained:[...document.querySelectorAll('.cw-book-controls select')].every(select=>{const box=select.getBoundingClientRect();return box.left>=parent.left&&box.right<=parent.right&&box.top>=parent.top&&box.bottom<=parent.bottom})});
      }
      return {returning,switched,bounds,saved:JSON.parse(localStorage.getItem('opentrading:preferences:order-book'))};
    `)
    assert.equal(navigation.returning.interval,'2000');assert.equal(navigation.returning.bid,'104')
    assert.equal(navigation.switched.interval,'2000');assert.equal(navigation.switched.bid,'200')
    assert.ok(navigation.bounds.every(value=>value.contained),JSON.stringify(navigation.bounds));assert.equal(navigation.saved.refreshInterval,2000)
    await page.navigate(session.origin+'/__tests__/blank');await installBooks(page);await page.evaluate(mount)
    assert.equal((await page.evaluate('return readBook()')).interval,'2000')
    await page.evaluate(`chooseInterval(500);await settle()`)
    await page.navigate(session.origin+'/__tests__/blank');await installBooks(page);await page.evaluate(mount)
    assert.equal((await page.evaluate('return readBook()')).interval,'500')
  }finally{await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('book grouping, amount units and visibility survive hiding, active chart changes and a saved layout reload',options,async()=>{
  const page=await pageAt()
  try{
    await page.viewport(1440,900);await installBooks(page);assert.deepEqual(await mountWorkspace(page),[])
    const before=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      window.savedLayouts=[];const documents=chartApi.documents,save=chartApi.save;
      chartApi.documents=async kind=>kind==='layouts'?savedLayouts:documents(kind);
      chartApi.save=async(kind,id,body)=>{const saved=await save(kind,id,body);if(kind==='layouts')savedLayouts=[saved];return saved};
      document.querySelector('.cw-book-toggle').click();await settle();
      const grouping=document.querySelector('.cw-book-controls select');grouping.value='50';grouping.dispatchEvent(new Event('change',{bubbles:true}));
      const units=document.querySelectorAll('.cw-book-controls select')[1];units.selectedIndex=1;units.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      const first=bookSockets.at(-1);document.querySelector('.cw-book-toggle').click();await settle();
      const hidden=!document.querySelector('.cw-book').checkVisibility()&&first.readyState===3;
      document.querySelector('.cw-book-toggle').click();await settle();
      await setup.chart.setLayout('2h');const cells=workspace.cells();workspace.setActiveCell(cells[1].id);await setup.chart.selectSymbol(catalog[1].id);await settle();
      bookSockets.at(-1).snapshot();await settle();await setup.saveNow(true);
      const value={hidden,grouping:grouping.value,quote:units.selectedIndex,saved:savedLayouts.at(-1)?.data,
        rows:document.querySelectorAll('.cw-book-row').length,title:document.querySelector('.cw-book-title').textContent,errors};
      app.unmount();await settle();return value;
    `)
    assert.equal(before.hidden,true);assert.equal(before.grouping,'50');assert.equal(before.quote,1);assert.equal(before.rows,2);assert.match(before.title,/ETH/)
    assert.equal(before.saved.bookOpen,true);assert.equal(before.saved.bookGrouping,50);assert.equal(before.saved.bookQuote,true);assert.deepEqual(before.errors,[])
    assert.deepEqual(await mountWorkspace(page,{persistDocuments:true}),[])
    const restored=await page.evaluate(`
      const value={open:document.querySelector('.cw-book').checkVisibility(),grouping:document.querySelector('.cw-book-controls select').value,
        quote:document.querySelectorAll('.cw-book-controls select')[1].selectedIndex,title:document.querySelector('.cw-book-title').textContent};
      document.querySelector('.cw-book-toggle').click();await settle();await setup.saveNow(true);
      value.savedClosed=savedLayouts.at(-1).data.bookOpen===false;app.unmount();await settle();return value;
    `)
    assert.equal(restored.open,true);assert.equal(restored.grouping,'50');assert.equal(restored.quote,1);assert.match(restored.title,/ETH/);assert.equal(restored.savedClosed,true)
    assert.deepEqual(await mountWorkspace(page,{persistDocuments:true}),[])
    const closed=await page.evaluate(`const value={visible:document.querySelector('.cw-book').checkVisibility(),grouping:setup.bookGrouping,quote:setup.bookQuote};app.unmount();return value`)
    assert.deepEqual(closed,{visible:false,grouping:50,quote:true})
  }finally{await page.close()}
})
