import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
let session
after(async()=>{await session?.close()})
const options={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER||process.env.OPENTRADING_TEST_COLLECT==='1'}
const near=(a,b)=>assert.ok(Math.abs(a-b)<Math.max(1,Math.abs(b))*1e-8,`${a} != ${b}`)
async function books(page,auto=true){
  const install=auto=>{
    window.bookSockets=[];const NativeWebSocket=WebSocket
    window.WebSocket=function(url,...args){
      if(!String(url).includes('/order-book/stream'))return new NativeWebSocket(url,...args)
      const stream={url:String(url),readyState:0,close(){if(this.readyState===3)return;this.readyState=3;this.onclose?.({})},send(){},snapshot(sequence='1',asks=[['101','1'],['102','2']],bids=[['99','1'],['98','2']],age=0){
        this.onmessage?.({data:JSON.stringify({type:'snapshot',symbol:new URL(this.url).searchParams.get('symbol'),levels:20,sequence,received_at:Date.now()-age,bids,asks})})
      }}
      bookSockets.push(stream);queueMicrotask(()=>{stream.readyState=1;stream.onopen?.();if(auto)stream.snapshot()});return stream
    }
    for(const key of ['CONNECTING','OPEN','CLOSING','CLOSED'])WebSocket[key]=NativeWebSocket[key]
  }
  await page.evaluate('return ('+install.toString()+')(input)',auto)
}

test('live book settings, partial limits, reload, remaining fills and detailed journal use the same liquidity',options,async()=>{
  session??=await browserSession({publicSite:false});const context=await session.context();let page=await session.page(context)
  try{
    await books(page);assert.deepEqual(await mountWorkspace(page),[])
    const before=await page.evaluate(`
      const paper=setup.chart.paper;await paper.initialize();await setup.chart.journal.ready;
      if(!paper.setInitialBalance(1000))throw Error(paper.error.value);
      const settings=await openTradingSettings('costs'),form=settings.querySelector('form'),mode=form.querySelector('select');
      mode.value='book';mode.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      const assumptions=form.querySelectorAll('.cw-paper-execution').length;
      form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await waitFor(()=>paper.costs.value.mode==='book');await closeTradingSettings();
      await waitFor(()=>paper.account.executableQuote(1)===101);
      const ticket=document.querySelector('.cw-ticket'),kind=ticket.querySelector('.cw-ticket-kind');kind.value='limit';kind.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      const level=ticket.querySelector('.cw-ticket-price input');level.value='101';level.dispatchEvent(new Event('input',{bubbles:true}));paper.amount.value=303.303;await settle();
      ticket.querySelector('.cw-replay-buy').click();await waitFor(()=>!paper.loading.value&&paper.account.position);await setup.chart.journal.flush();
      const {validatePaperRecords}=await import('/src/modules/chartWorkspace/paperJournalModel.ts');validatePaperRecords(setup.chart.journal.records.value);
      const settingsAgain=await openTradingSettings('costs');const locked=settingsAgain.querySelector('select').disabled;await closeTradingSettings();
      return {quantity:paper.account.position.quantity,pending:paper.account.pending.quantity,requested:setup.chart.journal.records.value[0].placed.quantity,fill:JSON.parse(JSON.stringify(paper.account.entries[0])),assumptions,locked,sockets:bookSockets.length,errors};
    `)
    near(before.quantity,1);near(before.pending,before.requested-1);assert.equal(before.fill.price,101);assert.equal(before.fill.execution.book.levels.length,1)
    assert.equal(before.assumptions,0);assert.equal(before.locked,true);assert.equal(before.sockets,1);assert.deepEqual(before.errors,[])
    await page.close();page=await session.page(context);await books(page,false);assert.deepEqual(await mountWorkspace(page),[])
    const restored=await page.evaluate(`
      const paper=setup.chart.paper,journal=setup.chart.journal;await paper.initialize();await journal.ready;await waitFor(()=>bookSockets.length===1);
      const original={quantity:paper.account.position.quantity,pending:paper.account.pending.quantity,quote:Number.isFinite(paper.account.executableQuote(1))};
      bookSockets[0].snapshot('2',[['100.5','1'],['102','2']]);await settle();
      const second=paper.account.position.quantity;bookSockets[0].snapshot('3',[['100','2'],['102','1']]);await settle();await journal.flush();
      const {validatePaperRecords,paperJournalExport}=await import('/src/modules/chartWorkspace/paperJournalModel.ts');validatePaperRecords(journal.records.value);
      const entries=JSON.parse(JSON.stringify(paper.account.entries)),remaining=paper.account.pendingOrders.length;
      if(!await paper.close())throw Error(paper.error.value);await journal.flush();validatePaperRecords(journal.records.value);
      document.querySelectorAll('.cw-bottom-tabs button')[2].click();
      await waitFor(()=>document.querySelector('.paper-journal tbody button'));
      document.querySelector('.paper-journal tbody button').click();
      await waitFor(()=>document.querySelector('.paper-detail'));
      const details=[...document.querySelectorAll('.paper-book-fill')];details.forEach(node=>node.open=true);await settle();
      return {original,second,entries,remaining,position:!!paper.account.position,record:paperJournalExport(journal.records.value).records[0],detailCount:details.length,detail:details[0]?.textContent,errors};
    `)
    near(restored.original.quantity,1);assert.equal(restored.original.quote,false);near(restored.second,2)
    near(restored.entries.reduce((sum,entry)=>sum+entry.quantity,0),before.requested);assert.equal(restored.entries.length,3)
    assert.equal(new Set(restored.entries.map(entry=>entry.fillId)).size,3);assert.equal(new Set(restored.entries.map(entry=>entry.orderId)).size,1)
    assert.equal(restored.remaining,0);assert.equal(restored.position,false);assert.equal(restored.record.state,'closed');assert.ok(restored.detailCount>=4);assert.match(restored.detail,/盘口成交明细/);assert.match(restored.detail,/101/);assert.deepEqual(restored.errors,[])
    const backup=await page.evaluate(`return await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).exportBrowserData()`)
    const other=await session.page(await session.context())
    try{
      const result=await other.evaluate(`await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).importBrowserData(JSON.stringify(input));return {records:await (await import('/src/modules/personal/browserPaperStore.ts')).paperStore.list(),costs:JSON.parse(localStorage.getItem('opentrading:paper-costs'))}`,backup)
      assert.deepEqual(result.records,backup.records['paper-trades']);assert.equal(result.costs['binance:spot:BTCUSDT'].mode,'book')
    }finally{await other.close()}
  }finally{await page.close()}
})

test('expired depth waits for a new book, avoids quote fallback and cancels an in-flight wait on disposal',options,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    await books(page,false);assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const paper=setup.chart.paper;await paper.initialize();let quoteCalls=0;const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');chartApi.quotes=async()=>{quoteCalls++;throw Error('No quote fallback')};
      if(!paper.setCosts({mode:'book',maker:0,taker:0,funding:false}))throw Error(paper.error.value);await waitFor(()=>bookSockets.length===1);
      bookSockets[0].snapshot('1',undefined,undefined,6000);paper.amount.value=202;const pending=paper.place(1,'market',100);await settle();const waiting=paper.loading.value&&!paper.account.position;
      bookSockets[0].snapshot('2');const success=await pending;await setup.chart.journal.flush();const filled=paper.account.position.quantity;
      bookSockets[0].snapshot('3',undefined,undefined,6000);const closing=paper.close();await settle();const held=paper.account.position.quantity;paper.dispose();const cancelled=await closing;
      return {waiting,success,filled,held,cancelled,quoteCalls,closed:bookSockets.every(socket=>socket.readyState===3),errors};
    `)
    assert.equal(result.waiting,true);assert.equal(result.success,true);assert.ok(result.filled>1&&result.filled<3);near(result.held,result.filled)
    assert.equal(result.cancelled,false);assert.equal(result.quoteCalls,0);assert.equal(result.closed,true);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('fresh server book timestamps cannot delay a newly placed protective stop or backdate its fill',options,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    await books(page);assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const paper=setup.chart.paper;await paper.initialize();paper.setCosts({mode:'book',maker:0,taker:0,funding:false});await waitFor(()=>paper.account.executableQuote(1)===101);
      paper.amount.value=101;if(!await paper.place(1,'market',100,{stopLoss:95}))throw Error(paper.error.value);
      const entered=paper.account.entries[0].time;bookSockets[0].snapshot('2',[['95','2'],['96','1']],[['94','2'],['93','1']],1500);await settle();await setup.chart.journal.flush();
      const trade=paper.account.trades[0];return {position:!!paper.account.position,entered,trade:JSON.parse(JSON.stringify(trade)),errors};
    `)
    assert.equal(result.position,false);assert.equal(result.trade.reason,'sl');assert.ok(result.trade.exitedAt>=result.entered)
    assert.ok(result.trade.exitExecution.book.observedAt<result.entered);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
