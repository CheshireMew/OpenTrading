import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { browserSession } from './helpers/browserSession.mjs'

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
    api.quotes = async ids => ids.map(id => ({id,price:prices[id],updated_at:Math.max(Date.now(),++clock)}));
    window.callbacks = new Map(); window.symbolId = vue.ref(symbols[0].id);
    window.journal = createJournal(); await journal.ready;
    window.paper = createPaper({workspace:vue.shallowRef({active:{chart:{}}}),symbols:vue.ref(symbols),symbolId,timeframe:vue.ref('1h'),journal,
      subscribe:(id,tf,cb)=>{callbacks.set(id,cb);return()=>callbacks.delete(id)}});
    await paper.initialize();
    window.tick = (id,price) => {prices[id]=price; callbacks.get(id)({price,observedAt:Math.max(Date.now(),++clock)});};
  `)
}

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
    const exported=journalModel.paperJournalExport(journal.records.value);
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
    const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
    const component=(await import('/src/components/chartWorkspace/WorkspacePaperJournal.vue')).default;
    document.documentElement.style.cssText='--cw-text:var(--ui-text);--cw-muted:var(--ui-muted);--cw-border:var(--ui-border);--cw-hover:var(--ui-hover);--cw-input:var(--ui-toolbar);';
    document.getElementById('app').style.cssText='height:760px;display:flex;background:var(--ui-panel);';
    window.app=vue.createApp(component,{journal});app.use(i18n);app.mount('#app');await vue.nextTick();
    if(!document.querySelector('.paper-detail'))document.querySelector('tbody button').click();await vue.nextTick();
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copied=text}}});
    [...document.querySelectorAll('button')].find(button=>button.textContent==='复制 AI 复盘').click();
    while(!window.copied)await new Promise(resolve=>setTimeout(resolve,0));
  `)
  assert.match(await reloaded.evaluate(`return copied`), /突破后入场/)
  assert.match(await reloaded.evaluate(`return copied`), /opentrading-paper-journal/)
  const evidence = process.env.OPENTRADING_TEST_ARTIFACTS
  if (evidence) { await mkdir(evidence, { recursive: true }); await writeFile(path.join(evidence, 'journal-desktop.png'), await reloaded.screenshot()) }
  const ui = await reloaded.evaluate(`
    const filters=document.querySelectorAll('.paper-tools select');filters[2].value='cancelled';filters[2].dispatchEvent(new Event('change',{bubbles:true}));await vue.nextTick();
    const cancelled=document.querySelectorAll('tbody tr').length;
    filters[2].value='';filters[2].dispatchEvent(new Event('change',{bubbles:true}));await vue.nextTick();
    if(!document.querySelector('.paper-detail'))document.querySelector('tbody button').click();await vue.nextTick();
    const note=document.querySelector('.paper-note-label textarea');note.value='补充复盘';note.dispatchEvent(new Event('input',{bubbles:true}));await vue.nextTick();
    [...document.querySelectorAll('.paper-detail button')].find(button=>button.textContent==='保存').click();
    while(!journal.records.value.some(row=>row.note==='补充复盘'))await new Promise(resolve=>setTimeout(resolve,0));
    return {cancelled,note:journal.records.value.some(row=>row.note==='补充复盘')};
  `)
  assert.deepEqual(ui, { cancelled: 1, note: true })
  await reloaded.viewport(390, 780)
  assert.equal(await reloaded.evaluate(`return document.documentElement.scrollWidth<=innerWidth`), true)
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
  assert.deepEqual(await reopened.evaluate(`return journal.records.value.map(row=>row.state).sort()`), ['closed', 'interrupted', 'interrupted'])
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
    const list=store.list;store.list=async()=>{throw new Error('Browser storage is unavailable')};
    const unavailable=createJournal();await unavailable.ready;let rejected=false;
    try{await unavailable.flush()}catch{rejected=true}
    const error=unavailable.error.value;store.list=list;await unavailable.retry();unavailable.dispose();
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
