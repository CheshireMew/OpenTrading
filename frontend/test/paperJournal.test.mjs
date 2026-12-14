import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { browserSession } from './helpers/browserSession.mjs'
import { auditTableAlignment } from './helpers/tableAlignment.mjs'

let session
const browser = async () => session ??= await browserSession()
after(async () => { await session?.close() })
const options = { timeout: 60_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }

async function prepare(page) {
  await page.evaluate(`
    window.vue = await import('/test/helpers/vuePage.ts');
    window.api = (await import('/src/modules/chartWorkspace/api.ts')).chartApi;
    window.model = await import('/src/modules/chartWorkspace/replayModel.ts');
    window.journalModel = await import('/src/modules/chartWorkspace/paperJournalModel.ts');
    window.createJournal = (await import('/src/modules/chartWorkspace/paperJournal.ts')).createPaperJournal;
    window.createPaper = (await import('/src/modules/chartWorkspace/workspacePaper.ts')).createWorkspacePaper;
    window.store = (await import('/src/modules/personal/browserPaperStore.ts')).paperStore;
    window.symbols = [{id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',currency:'USDT',timeframes:['1m','1h'],timezone:'UTC',session:'24x7',metadata:{mintick:.01,mincontract:.01,basecurrency:'BTC'}},
      {id:'binance:spot:ETHUSDC',symbol:'ETHUSDC',name:'ETH/USDC',exchange:'binance',market:'spot',currency:'USDC',timeframes:['1m','1h'],metadata:{mintick:.01,mincontract:.01}}];
    window.prices = Object.fromEntries(symbols.map(info => [info.id, 100]));
    window.clock = Date.now();
    localStorage.setItem('opentrading:paper-costs',JSON.stringify(Object.fromEntries(symbols.map(info=>[info.id,{maker:0,taker:0,funding:false}]))));
    api.quotes = async ids => ids.map(id => ({id,price:prices[id],updated_at:Math.max(Date.now(),++clock)}));
    window.callbacks = new Map(); window.symbolId = vue.ref(symbols[0].id);
    window.journal = createJournal(); await journal.ready;
    window.paper = createPaper({workspace:vue.shallowRef({active:{chart:{}}}),symbols:vue.ref(symbols),symbolId,timeframe:vue.ref('1h'),journal,
      subscribe:(id,tf,cb)=>{callbacks.set(id,cb);return()=>callbacks.delete(id)}});
    await paper.initialize();
    window.tick = (id,price) => {prices[id]=price; callbacks.get(id)({price,observedAt:Math.max(Date.now(),++clock)});};
  `)
}

test('two windows cannot reserve the same USDT for different symbols',options,async()=>{
  const instance=await browser(),context=await instance.context()
  const left=await instance.page(context),right=await instance.page(context)
  try {
    await prepare(left);await prepare(right)
    for(const [i,page] of [left,right].entries())await page.evaluate(`
      symbols[1].currency='USDT';symbolId.value=symbols[input].id;await vue.nextTick()
      if(!paper.setInitialBalance(10000))throw Error(paper.error.value)
      paper.amount.value=8000`,i)
    const placed=await Promise.all([left,right].map(page=>page.evaluate("return await paper.place(1,'limit',90)")))
    assert.deepEqual([...placed].sort(),[false,true])
    const count=await left.evaluate("return (await store.active()).length")
    assert.equal(count,1)
    const loser=placed[0]?right:left
    assert.equal(await loser.evaluate("return paper.account.pendingOrders.length"),0)
  }finally{await left.close();await right.close()}
})

test('corn paper contracts preserve cent quotes, dollar P&L and contract units through journal reload', options, async () => {
  const instance=await browser(),context=await instance.context();let page=await instance.page(context);await prepare(page)
  const opened=await page.evaluate(`
    const corn={id:'commodity:cbot:ZC1.CBOT',symbol:'ZC1.CBOT',name:'Corn',exchange:'CBOT',market:'commodity',currency:'USD',timeframes:['15m','1h'],timezone:'America/Chicago',session:'regular',metadata:{mintick:.25,mincontract:1,pointvalue:50,quote_unit:'US¢/bu',quote_unit_zh:'美分/蒲式耳',source_currency:'USX'}};
    symbols[0]=corn;symbolId.value=corn.id;prices[corn.id]=400;await vue.nextTick();
    paper.setInitialBalance(50000);paper.amount.value=40000;
    const placed=await paper.place(1,'market',400);await journal.flush();journalModel.validatePaperRecords(journal.records.value);
    return {placed,error:paper.error.value,quantity:paper.account.position?.quantity,used:paper.account.used,point:journal.records.value[0]?.pointValue};
  `)
  assert.deepEqual(opened,{placed:true,error:'',quantity:2,used:40000,point:50})
  await page.close();page=await instance.page(context);await prepare(page)
  const result=await page.evaluate(`
    const saved=journal.records.value.find(row=>row.symbol.market==='commodity');symbols.push(saved.symbol);symbolId.value=saved.symbol.id;prices[saved.symbol.id]=400.25;await vue.nextTick();
    tick(saved.symbol.id,400.25);const restored={quantity:paper.account.position.quantity,point:paper.account.pointValue,pnl:paper.account.unrealized};
    await paper.close();await journal.flush();const records=await store.list();journalModel.validatePaperRecords(records);
    const closed=records.find(row=>row.symbol.id===saved.symbol.id);
    const {runPineComputation}=await import('/src/modules/chartWorkspace/pineComputation.mjs');
    const time=Date.UTC(2026,11,1,14,30),bars=[400,400,400.25,400.25].map((price,index)=>({time:time+index*900000,closeTime:time+(index+1)*900000,open:price,high:price+.25,low:price-.25,close:price,volume:10,closed:true}));
    const pine=await runPineComputation({symbol:saved.symbol,bars,frozen:true,source:'//@version=6\\nstrategy("Corn",initial_capital=100000)\\nif bar_index==0 and syminfo.type=="futures"\\n    strategy.entry("L",strategy.long,qty=1)\\nif bar_index==2\\n    strategy.close("L")',request:{symbol:saved.symbol.id,timeframe:'15m',start:time,end:time+3600000,props:{},inputs:{}}},{hash:()=>''});
    return {restored,state:closed.state,profit:closed.fills[0].profit,point:closed.pointValue,pineProfit:pine.trades[0]?.profit,adapter:pine.provenance.adapter};
  `)
  assert.deepEqual(result,{restored:{quantity:2,point:50,pnl:25},state:'closed',profit:25,point:50,pineProfit:12.5,adapter:'opentrading-27'})
  await page.close()
})

test('scale-ins, concurrent entries, capital and protective exits survive reload as one trade', options, async () => {
  const instance=await browser(),context=await instance.context(),page=await instance.page(context)
  await prepare(page)
  const before=await page.evaluate(`
    paper.setInitialBalance(1000);paper.amount.value=200;await paper.place(1,'market',100);
    paper.account.setProtection({takeProfit:130,stopLoss:70},clock);
    paper.amount.value=180;await paper.place(1,'limit',90);
    paper.amount.value=220;await paper.place(1,'stop',110);
    tick(symbols[0].id,90);
    paper.amount.value=80;await paper.place(1,'limit',80);await paper.close(1);
    await journal.saveNote(journal.records.value[0].id,'分批建仓，保留全仓保护。');await journal.flush();
    journalModel.validatePaperRecords(journal.records.value);
    return {records:journal.records.value,capital:paper.capital.value,position:journalModel.paperCopy(paper.account.position)};
  `)
  assert.equal(before.records.length,1);assert.equal(before.records[0].entries.length,2)
  assert.equal(before.records[0].pendingOrders.length,2);assert.equal(before.position.quantity,3);assert.equal(before.position.price,95)
  assert.equal(before.capital.available,410);assert.equal(before.capital.reserved,300)
  await page.close()
  const reloaded=await instance.page(context)
  await prepare(reloaded)
  const after=await reloaded.evaluate(`
    const restored={initial:paper.capital.value.initial,available:paper.capital.value.available,position:journalModel.paperCopy(paper.account.position),pending:paper.account.pendingOrders.length};
    tick(symbols[0].id,110);paper.account.addExit(120,clock,1);tick(symbols[0].id,120);await paper.close();await journal.flush();
    journalModel.validatePaperRecords(journal.records.value);
    const backup=journalModel.paperJournalExport(journal.records.value);
    return {restored,backup,capital:paper.capital.value};
  `)
  assert.equal(after.restored.initial,1000);assert.equal(after.restored.available,410)
  assert.equal(after.restored.position.quantity,3);assert.equal(after.restored.pending,2)
  assert.equal(after.backup.records.length,1)
  const record=after.backup.records[0]
  assert.equal(record.state,'closed');assert.deepEqual(record.entries.map(entry=>entry.kind),['market','limit','stop'])
  assert.deepEqual(record.fills.map(fill=>fill.quantity),[1,1,4]);assert.equal(record.pendingOrders.length,0)
  assert.equal(record.events.at(-1).type,'cancelled');assert.equal(record.note,'分批建仓，保留全仓保护。')
  assert.equal(after.backup.summary[0].closed,1);assert.equal(after.capital.available,1090)
  const imported=await instance.page(await instance.context())
  const restored=await imported.evaluate(`
    const {createPaperJournal}=await import('/src/modules/chartWorkspace/paperJournal.ts');const journal=createPaperJournal();await journal.ready;
    await journal.importRecords(JSON.stringify(input));return await (await import('/src/modules/personal/browserPaperStore.ts')).paperStore.list();
  `,after.backup)
  assert.deepEqual(restored,after.backup.records)
})

test('compact order ticket handles all three orders, scaling, partial exits and full stop protection', options, async () => {
  const instance=await browser(),page=await instance.page(await instance.context())
  await page.viewport(1280,720);await prepare(page)
  await page.evaluate(`
    await import('/src/style.css');const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
    window.errors=[];const host=document.createElement('div');host.style.cssText='position:fixed;inset:0;background:var(--ui-panel);';document.body.append(host);
    const r={open:vue.ref(false),active:vue.ref(false),loading:vue.ref(false),now:vue.ref(0),error:vue.ref('')};
    const {createWorkspaceTradingOrders}=await import('/src/modules/chartWorkspace/workspaceTradingOrders.ts');
    window.orders=createWorkspaceTradingOrders({target:vue.computed(()=>paper),replay:r,paper:()=>paper,beforeChange(){}});
    const component=(await import('/src/components/chartWorkspace/WorkspaceReplayControls.vue')).default;
    window.app=vue.createApp(component,{controller:r,paper,orders,host,geometry:{right:1280,top:0,bottom:720,labelLeft:8,labelRight:1272,lines:[]},timeZone:'UTC',dateOpen:false,orderError:'',visible:true});
    app.config.errorHandler=error=>errors.push(String(error));app.use(i18n);app.mount('#app');await vue.nextTick();for(let i=0;i<100&&!document.querySelector('tbody button');i++)await new Promise(resolve=>setTimeout(resolve,20));
    if(errors.length)throw Error(errors.join('; '));
    window.setInput=(selector,value)=>{const input=document.querySelector(selector);input.value=String(value);input.dispatchEvent(new Event('input',{bubbles:true}));};
    window.setKind=async kind=>{const select=document.querySelector('.cw-ticket-kind');select.value=kind;select.dispatchEvent(new Event('change',{bubbles:true}));await vue.nextTick();};
    window.idle=async()=>{for(let i=0;i<200;i++){await new Promise(resolve=>setTimeout(resolve,5));if(!paper.loading.value&&!journal.saving.value){await vue.nextTick();return;}}throw Error('Trading did not settle');};
    if(!paper.setInitialBalance(1000))throw Error(paper.error.value);
    document.querySelector('.cw-ticket-options-toggle').click();await vue.nextTick();
    [...document.querySelectorAll('.cw-ticket-allocation button')].find(button=>button.textContent==='25%').click();await vue.nextTick();
    document.querySelector('.cw-replay-buy').click();await idle();
    setInput('.cw-ticket-quick input',250);document.querySelector('.cw-replay-buy').click();await idle();
    await setKind('limit');setInput('.cw-ticket-price input',95);setInput('.cw-ticket-quick input',95);document.querySelector('.cw-replay-buy').click();await idle();
    await setKind('stop');setInput('.cw-ticket-price input',110);setInput('.cw-ticket-quick input',110);document.querySelector('.cw-replay-buy').click();await idle();
    [...document.querySelectorAll('.cw-ticket-position-actions button')].find(button=>button.textContent==='计划').click();await vue.nextTick();
    const levels=document.querySelectorAll('.cw-ticket-levels input');levels[0].value='130';levels[0].dispatchEvent(new Event('input',{bubbles:true}));levels[1].value='90';levels[1].dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('.cw-ticket-body form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await idle();
    [...document.querySelectorAll('.cw-ticket-position-actions button')].find(button=>button.textContent==='减仓').click();await vue.nextTick();
    [...document.querySelectorAll('.cw-ticket-body .cw-quantity-stops button')].find(button=>button.textContent==='50%').click();await vue.nextTick();
    document.querySelector('form.cw-ticket-body').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await idle();
  `)
  const partial=await page.evaluate(`return {quantity:paper.account.position.quantity,pending:paper.account.pendingOrders.length,available:paper.capital.value.available,exits:paper.account.position.exits.length,errors}`)
  assert.deepEqual(partial,{quantity:2.5,pending:2,available:545,exits:2,errors:[]})
  const evidence=process.env.OPENTRADING_TEST_ARTIFACTS
  if(evidence)await writeFile(path.join(evidence,'trading-ticket-desktop.png'),await page.screenshot())
  await page.viewport(390,720)
  const mobile=await page.evaluate(`
    await new Promise(resolve=>setTimeout(resolve,80));const panel=document.querySelector('.cw-replay-floating'),rect=panel.getBoundingClientRect();
    return {left:rect.left,right:rect.right,overflow:panel.scrollWidth-panel.clientWidth,errors};
  `)
  assert.ok(mobile.left>=0&&mobile.right<=390,JSON.stringify(mobile));assert.ok(mobile.overflow<=1,JSON.stringify(mobile));assert.deepEqual(mobile.errors,[])
  if(evidence)await writeFile(path.join(evidence,'trading-ticket-narrow.png'),await page.screenshot())
  const closed=await page.evaluate(`
    tick(symbols[0].id,95);tick(symbols[0].id,110);const scaled={quantity:paper.account.position.quantity,price:paper.account.position.price};
    tick(symbols[0].id,90);await idle();journalModel.validatePaperRecords(journal.records.value);
    return {scaled,position:!!paper.account.position,pending:paper.account.pendingOrders.length,capital:paper.capital.value,record:journal.records.value[0],errors};
  `)
  assert.equal(closed.scaled.quantity,4.5);assert.ok(Math.abs(closed.scaled.price-455/4.5)<1e-10)
  assert.equal(closed.position,false);assert.equal(closed.pending,0);assert.equal(closed.capital.available,950)
  assert.equal(closed.record.entries.length,4);assert.equal(closed.record.fills.at(-1).reason,'sl');assert.deepEqual(closed.errors,[])
  await page.evaluate(`app.unmount();orders.dispose();paper.dispose();journal.dispose()`)
})

test('journal records live orders, partial exits and notes across reload, backup and AI review without server writes', options, async () => {
  const instance = await browser(), context = await instance.context(), page = await instance.page(context)
  await prepare(page)
  const initial = await page.evaluate(`
    window.mutations=[];const realFetch=window.fetch.bind(window);
    window.fetch=(url,init)=>{if(!['GET','HEAD'].includes(init?.method??'GET'))mutations.push(String(url));return realFetch(url,init)};
    paper.amount.value=200;
    await paper.place(1,'limit',90); paper.account.move('entry',95,clock);
    paper.account.cancel('entry',clock);
    await paper.place(1,'market',100);
    const position=paper.account.position;
    paper.account.addExit(110,clock,.5);paper.account.addExit(90,clock);
    tick(symbols[0].id,111);
    paper.account.addExit(115,clock,.5);
    const active=journal.records.value.find(row=>row.state==='open');
    await journal.saveNote(active.id,'突破后入场，分批止盈，保留止损。');
    await journal.flush(); journalModel.validatePaperRecords(journal.records.value);
    return {records:journal.records.value,quantity:paper.account.position.quantity,realized:paper.account.realized,mutations};
  `)
  assert.equal(initial.records.length, 2)
  assert.equal(initial.quantity, 1.5)
  assert.equal(initial.realized, 5.5)
  assert.deepEqual(initial.mutations, [])
  const open = initial.records.find(row => row.state === 'open')
  assert.equal(open.fills.length, 1)
  assert.equal(open.note, '突破后入场，分批止盈，保留止损。')
  assert.deepEqual(initial.records.find(row => row.state === 'cancelled').events.map(row => row.type), ['placed', 'moved', 'cancelled'])
  await page.close()

  const reloaded = await instance.page(context)
  await prepare(reloaded)
  const restored = await reloaded.evaluate(`
    const before={quantity:paper.account.position.quantity,exits:paper.account.position.exits,realized:paper.account.realized,restored:paper.restored.value};
    paper.account.addExit(120,clock,.25);
    tick(symbols[0].id,121);tick(symbols[0].id,89);
    symbolId.value=symbols[1].id;paper.amount.value=100;await paper.place(-1,'market',100);tick(symbols[1].id,90);await paper.close();
    await journal.flush(); journalModel.validatePaperRecords(journal.records.value);
    const exported=journalModel.paperJournalExport(await store.list());
    return {before,exported,realized:paper.account.realized};
  `)
  assert.equal(restored.before.quantity, 1.5)
  assert.equal(restored.before.realized, 5.5)
  assert.equal(restored.before.restored, true)
  const btc = restored.exported.records.find(row => row.id === open.id)
  assert.equal(btc.state, 'closed')
  assert.equal(btc.fills.length, 4)
  assert.deepEqual(btc.fills.map(fill => fill.quantity), [.5, .5, .25, .75])
  assert.equal(new Set(btc.events.flatMap(event => event.order?.exits.map(exit => exit.target) ?? [])).size, 4)
  assert.equal(btc.note, open.note)
  assert.equal(restored.exported.summary.find(row => row.unit === 'USDT').closed, 1)
  assert.equal(restored.exported.summary.find(row => row.unit === 'USDC').realized, 10)
  assert.equal(restored.exported.summary.find(row => row.unit === 'USDT').realized, 13)
  assert.equal(restored.exported.execution.offlineExecution, false)

  const backup = await reloaded.evaluate(`return await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).exportBrowserData()`)
  assert.deepEqual(backup.records['paper-trades'], [...restored.exported.records].sort((a, b) => a.id.localeCompare(b.id)))
  const other = await instance.page(await instance.context())
  await other.evaluate(`await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).importBrowserData(JSON.stringify(input));`, backup)
  const imported = await other.evaluate(`return await (await import('/src/modules/personal/browserPaperStore.ts')).paperStore.list()`)
  assert.deepEqual(imported, backup.records['paper-trades'])
  const dedicated = await instance.page(await instance.context())
  await dedicated.evaluate(`const {createPaperJournal}=await import('/src/modules/chartWorkspace/paperJournal.ts');window.journal=createPaperJournal();await journal.ready;await journal.importRecords(JSON.stringify(input));`, restored.exported)
  assert.deepEqual(await dedicated.evaluate(`return await (await import('/src/modules/personal/browserPaperStore.ts')).paperStore.list()`), imported)

  await reloaded.viewport(1280, 780)
  await reloaded.evaluate(`
    await import('/src/style.css');
    const {theme}=(await import('/src/composables/useTheme.ts')).useTheme();theme.value='dark';
    const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
    const component=(await import('/src/components/chartWorkspace/WorkspacePaperJournal.vue')).default;
    document.documentElement.style.cssText='--cw-text:var(--ui-text);--cw-muted:var(--ui-muted);--cw-border:var(--ui-border);--cw-hover:var(--ui-hover);--cw-input:var(--ui-toolbar);';
    document.getElementById('app').style.cssText='height:760px;display:flex;background:var(--ui-panel);';
    window.app=vue.createApp(component,{journal});app.use(i18n);app.mount('#app');await vue.nextTick();for(let i=0;i<100&&!document.querySelector('tbody button');i++)await new Promise(resolve=>setTimeout(resolve,20));
    if(!document.querySelector('.paper-detail'))document.querySelector('tbody button').click();await vue.nextTick();for(let i=0;i<100&&!document.querySelector('.paper-detail');i++)await new Promise(resolve=>setTimeout(resolve,20));
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copied=text}}});
    [...document.querySelectorAll('button')].find(button=>button.textContent==='复制 AI 复盘').click();
    while(!window.copied)await new Promise(resolve=>setTimeout(resolve,0));
  `)
  assert.match(await reloaded.evaluate(`return copied`), /突破后入场/)
  assert.match(await reloaded.evaluate(`return copied`), /opentrading-paper-journal/)
  const evidence = process.env.OPENTRADING_TEST_ARTIFACTS
  const desktopAlignment=await auditTableAlignment(reloaded,'.paper-journal')
  assert.equal(desktopAlignment.headers,9);assert.ok(desktopAlignment.dataCells>=27);assert.deepEqual(desktopAlignment.bad,[])
  if (evidence) { await mkdir(evidence, { recursive: true }); await writeFile(path.join(evidence, 'journal-desktop.png'), await reloaded.screenshot()) }
  const ui = await reloaded.evaluate(`
    const filters=document.querySelectorAll('.paper-tools select');filters[2].value='cancelled';filters[2].dispatchEvent(new Event('change',{bubbles:true}));await vue.nextTick();
    for(let i=0;i<100&&document.querySelector('.paper-journal').getAttribute('aria-busy')==='true';i++)await new Promise(resolve=>setTimeout(resolve,20));
    const cancelled=document.querySelectorAll('tbody tr').length;
    filters[2].value='';filters[2].dispatchEvent(new Event('change',{bubbles:true}));await vue.nextTick();for(let i=0;i<100&&document.querySelector('.paper-journal').getAttribute('aria-busy')==='true';i++)await new Promise(resolve=>setTimeout(resolve,20));
    if(!document.querySelector('.paper-detail'))document.querySelector('tbody button').click();await vue.nextTick();for(let i=0;i<100&&!document.querySelector('.paper-detail');i++)await new Promise(resolve=>setTimeout(resolve,20));
    const note=document.querySelector('.paper-note-label textarea');note.value='补充复盘';note.dispatchEvent(new Event('input',{bubbles:true}));await vue.nextTick();
    [...document.querySelectorAll('.paper-detail button')].find(button=>button.textContent==='保存').click();
    while(!journal.records.value.some(row=>row.note==='补充复盘'))await new Promise(resolve=>setTimeout(resolve,0));
    return {cancelled,note:journal.records.value.some(row=>row.note==='补充复盘')};
  `)
  assert.deepEqual(ui, { cancelled: 1, note: true })
  await reloaded.viewport(390, 780)
  assert.equal(await reloaded.evaluate(`return document.documentElement.scrollWidth<=innerWidth`), true)
  assert.deepEqual((await auditTableAlignment(reloaded,'.paper-journal')).bad,[])
  if (evidence) await writeFile(path.join(evidence, 'journal-mobile.png'), await reloaded.screenshot())
  await Promise.all([reloaded.close(), other.close(), dedicated.close()])
})

test('immediate protective stops and opening-candle profits persist as completed fills without another quote', options, async () => {
  const instance=await browser(),page=await instance.page(await instance.context())
  try {
    await prepare(page)
    const result=await page.evaluate(`
      const rows=[];
      for(const side of [1,-1])for(const kind of ['immediate-stop','opening-profit']){
        const account=vue.reactive(new model.ReplayAccount()),tracker=journal.track(account,()=>({mode:'paper',sessionId:'check:'+side+':'+kind,symbol:symbols[0],timeframe:'1m'}));
        account.reset(100);account.prepare(side,'limit',100-side*5,2,clock);
        account.addExit(kind==='immediate-stop'?100-side*10:100+side*10,clock);
        if(kind==='immediate-stop')account.quote(100-side*20,++clock);
        account.submit(++clock);
        if(kind==='opening-profit')account.consume({time:clock+60000,closeTime:clock+120000,open:100-side*10,high:115,low:85,close:100-side*9,volume:1,closed:true});
        rows.push({kind,side,position:!!account.position,trades:account.trades.length});tracker.dispose();
      }
      await journal.flush();const saved=await store.list();journalModel.validatePaperRecords(saved);
      return {rows,saved:saved.map(row=>({state:row.state,quantity:row.fills[0]?.quantity,reason:row.fills[0]?.reason,events:row.events.map(event=>event.type)}))};
    `)
    assert.equal(result.saved.length,4)
    for(const row of result.rows){assert.equal(row.position,false);assert.equal(row.trades,1)}
    for(const row of result.saved){assert.equal(row.state,'closed');assert.equal(row.quantity,2);assert.ok(['sl','tp'].includes(row.reason));assert.equal(row.events.at(-1),'closed')}
  } finally {await page.close()}
})

test('replay journal preserves completed and unfinished entries after restart without inventing exits', options, async () => {
  const instance = await browser(), context = await instance.context(), page = await instance.page(context)
  await prepare(page)
  const result = await page.evaluate(`
    const {createWorkspaceReplay}=await import('/src/modules/chartWorkspace/workspaceReplay.ts');
    const start=Date.UTC(2026,0,1),minute=60_000;
    api.replayBars=async query=>({symbol:symbols[0],bars:query.start===undefined?[{time:start-minute,closeTime:start,open:100,high:101,low:99,close:100,volume:1,closed:true}]:Array.from({length:query.limit??200},(_,i)=>({time:query.start+i*minute,closeTime:query.start+(i+1)*minute,open:100,high:103,low:94,close:96,volume:1,closed:true}))});
    const chart={market:{bars:1000},renderer:{setWallClock(){}},data:{registerProvider(){},unregisterProvider(){},async ready(){}},async setMarket(){}};
    window.replay=createWorkspaceReplay({workspace:vue.shallowRef({active:{id:'c1',symbol:'opentrading:'+symbols[0].id,timeframe:'1',chart}}),symbols:vue.ref(symbols),journal});
    await replay.start(start);replay.amount.value=190;replay.place(1,'limit',95);await replay.step();replay.account.close(replay.now.value);
    replay.place(-1,'market');await journal.flush();
    return {sessionId:replay.sessionId.value};
  `)
  const other = await instance.page(context)
  await prepare(other)
  assert.equal(await other.evaluate(`return journal.records.value.find(row=>row.state==='open')?.sessionId`), result.sessionId)
  await other.close()
  const finished = await page.evaluate(`
    await replay.exit();await journal.flush();
    journalModel.validatePaperRecords(journal.records.value);
    const rows=journal.records.value,summary=journalModel.paperSummary(rows);
    return {rows,summary};
  `)
  assert.equal(finished.rows.length, 2)
  const closed = finished.rows.find(row => row.state === 'closed'), unfinished = finished.rows.find(row => row.state === 'interrupted')
  assert.equal(closed.mode, 'replay')
  assert.equal(closed.fills.length, 1)
  assert.equal(closed.fills[0].profit, 2)
  assert.equal(unfinished.fills.length, 0)
  assert.ok(unfinished.position)
  assert.equal(finished.summary[0].closed, 1)
  assert.equal(finished.summary[0].winRate, 1)
  await page.evaluate(`await replay.start(Date.UTC(2026,0,1));replay.place(1,'market');await journal.flush();`)
  await page.close()
  const reopened = await instance.page(context)
  await prepare(reopened)
  assert.deepEqual(await reopened.evaluate(`return (await store.list()).map(row=>row.state).sort()`), ['closed', 'interrupted', 'interrupted'])
  await reopened.close()
})

test('storage failures retain unsaved history for retry; competing tabs and invalid imports cannot overwrite records', options, async () => {
  const instance = await browser(), context = await instance.context(), page = await instance.page(context)
  await prepare(page)
  const retry = await page.evaluate(`
    const save=store.save;store.save=async()=>{throw new DOMException('full','QuotaExceededError')};
    const placed=await paper.place(1,'market',100),failed={placed,error:journal.error.value,records:journal.records.value.length};
    const rescue=journalModel.paperJournalExport(journal.records.value);store.save=save;await journal.retry();
    return {failed,rescue,saved:await store.list()};
  `)
  assert.equal(retry.failed.placed, false)
  assert.equal(retry.failed.records, 1)
  assert.match(retry.failed.error, /storage is full/)
  assert.deepEqual(retry.saved, retry.rescue.records)
  const recovery = await page.evaluate(`
    const id=journal.records.value[0].id;await journal.saveNote(id,'已保存的开仓理由');
    const save=store.save;store.save=async()=>{throw new DOMException('full','QuotaExceededError')};
    paper.account.addExit(130,clock);try{await journal.flush()}catch{}
    const rescueNote=journalModel.paperJournalExport(journal.records.value).records[0].note;
    store.save=save;await journal.retry();
    const snapshot=store.snapshot;store.snapshot=async()=>{throw new Error('Browser storage is unavailable')};
    const unavailable=createJournal();await unavailable.ready;let rejected=false;
    try{await unavailable.flush()}catch{rejected=true}
    const error=unavailable.error.value;store.snapshot=snapshot;await unavailable.retry();unavailable.dispose();
    return {rescueNote,rejected,error};
  `)
  assert.equal(recovery.rescueNote, '已保存的开仓理由')
  assert.equal(recovery.rejected, true)
  assert.match(recovery.error, /unavailable/)
  const other = await instance.page(context)
  await prepare(other)
  await page.evaluate(`paper.account.addExit(120,clock);await journal.flush();`)
  const conflict = await other.evaluate(`paper.account.addExit(80,clock);try{await journal.flush();return ''}catch(error){return error.message}`)
  assert.match(conflict, /another tab/)
  const safe = await page.evaluate(`return await store.list()`)
  assert.ok(safe[0].position.exits.some(exit => exit.price === 120))
  const invalid = await page.evaluate(`
    const records=journalModel.paperCopy(await store.list()),before=JSON.stringify(records);
    const copied=journalModel.paperCopy(records[0]);copied.id=crypto.randomUUID();
    const backup=journalModel.paperJournalExport([copied]);let error;
    try{await journal.importRecords(JSON.stringify(backup))}catch(cause){error=cause.message}
    return {error,unchanged:before===JSON.stringify(await store.list())};
  `)
  assert.match(invalid.error, /Duplicate active/)
  assert.equal(invalid.unchanged, true)
  const malformed = await page.evaluate(`
    const backup=journalModel.paperJournalExport(await store.list());backup.records[0].placed.quantity=-1;
    try{await journal.importRecords(JSON.stringify(backup));return ''}catch(error){return error.message}
  `)
  assert.match(malformed, /有效|valid/)
  await Promise.all([page.close(), other.close()])
})

test('first insufficient-funds refusals persist and full backups restore drawing templates and rejection evidence', options, async()=>{
  const instance=await browser(),page=await instance.page(await instance.context())
  try{
    await prepare(page)
    const backup=await page.evaluate(`
      const journal=createJournal();await journal.ready;
      const paper=createPaper({workspace:vue.shallowRef({active:{}}),symbols:vue.ref(symbols),symbolId:vue.ref(symbols[0].id),timeframe:vue.ref('1m'),journal,
        latestQuote:()=>({price:100,observedAt:Date.now()}),subscribe:()=>()=>{}});
      await paper.initialize();paper.amount.value=200000;
      if(await paper.place(1,'market',100))throw Error('An unaffordable order was accepted');
      await journal.flush();journalModel.validatePaperRecords(journal.records.value);
      const record=journal.records.value[0];
      if(record.state!=='rejected'||record.events[0].reason!=='paperInsufficientFunds'||record.fills.length)throw Error('Missing rejection evidence');
      const templates=await import('/src/modules/chartWorkspace/drawingTemplates.ts');
      templates.saveDrawingTemplate('My line',{type:'trendline',style:{lineColor:'#123456',lineWidth:2,lineStyle:'solid'},props:{extendRight:true}});
      const backup=await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).exportBrowserData();
      paper.dispose();journal.dispose();return backup;
    `)
    assert.ok(backup.preferences['opentrading.chart.drawing-templates'])
    const other=await instance.page(await instance.context())
    try{
      const restored=await other.evaluate(`
        await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).importBrowserData(JSON.stringify(input));
        const records=await (await import('/src/modules/personal/browserPaperStore.ts')).paperStore.list();
        const templates=(await import('/src/modules/chartWorkspace/drawingTemplates.ts')).drawingTemplates('trendline');
        return {state:records[0].state,events:records[0].events.map(event=>event.type),template:templates[0].name};
      `,backup)
      assert.deepEqual(restored,{state:'rejected',events:['rejected'],template:'My line'})
    }finally{await other.close()}
  }finally{await page.close()}
})

test('fees and late funding retain their original book through close, reload and export', options, async()=>{
  const instance=await browser(),context=await instance.context(),page=await instance.page(context)
  try{
    await prepare(page)
    const first=await page.evaluate(`
      paper.setInitialBalance(1000);paper.setCosts({maker:.001,taker:.002,funding:false});paper.amount.value=200.4;
      await paper.place(1,'market',100);const entry=paper.account.entries[0];entry.fundingEnabled=true;
      const oldBook=paper.account.position.bookId;await new Promise(resolve=>setTimeout(resolve,5));await paper.close(1);
      const settlement={time:entry.time+1,rate:.001,markPrice:120};
      // Exposure existed at settlement; the record can arrive after the position closes.
      await paper.close();
      paper.amount.value=100.2;await paper.place(1,'market',100);
      paper.account.applyFunding(settlement);paper.account.applyFunding(settlement);
      await journal.flush();journalModel.validatePaperRecords(journal.records.value);
      const old=journal.records.value.find(row=>row.entries?.some(entry=>entry.bookId===oldBook));
      return {balance:paper.account.balance,book:old,records:journal.records.value,exported:journalModel.paperJournalExport(journal.records.value)};
    `)
    assert.equal(first.book.funding.length,1);assert.equal(first.book.funding[0].quantity,2)
    assert.equal(first.book.state,'closed');assert.ok(Math.abs(first.book.funding[0].payment-.24)<1e-10)
    assert.equal(first.records.filter(row=>row.funding?.length).length,1)
    assert.match(first.exported.execution.returns,/Net of/)
    await page.evaluate(`paper.dispose();journal.dispose()`)
    await page.close()
    const restored=await instance.page(context)
    try{
      await prepare(restored)
      const state=await restored.evaluate(`journalModel.validatePaperRecords(journal.records.value);return {balance:paper.account.balance,fees:paper.account.fees,funding:(await store.list()).flatMap(row=>row.funding??[]).length}`)
      assert.equal(state.balance,first.balance);assert.equal(state.funding,1);assert.ok(state.fees>0)
      await restored.evaluate(`paper.dispose();journal.dispose()`)
    }finally{await restored.close()}
  }finally{await page.close().catch(()=>{})}
})
