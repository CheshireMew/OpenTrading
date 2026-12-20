import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'

let session
after(async()=>{await session?.close()})
const browser={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER}
const near=(value,expected)=>assert.ok(Math.abs(value-expected)<=Math.max(1,Math.abs(expected))*1e-8,`${value} != ${expected}`)
const costsForm=`
  const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
  const ticket=document.querySelector('.cw-ticket');
  const button=text=>[...ticket.querySelectorAll('button')].find(node=>node.textContent.trim()===text);
  const settings=await openTradingSettings('costs');
  const form=settings.querySelector('form'),fields=form.querySelectorAll('input[type=number]');
  ['0.1','0.2','2','1','10000'].forEach((value,index)=>{fields[index].value=value;fields[index].dispatchEvent(new Event('input',{bubbles:true}))});
  form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
  await waitFor(()=>settings.querySelector('[role=status]'));await closeTradingSettings();
`;

test('live UI saves execution assumptions, respects a full budget, and restores partial cost evidence before closing',browser,async()=>{
  session??=await browserSession({publicSite:false});const context=await session.context();let page=await session.page(context)
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const initial=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      chartApi.quotes=async ids=>ids.map(id=>({id,price:100,updated_at:Date.now()}));
      const paper=setup.chart.paper;await paper.initialize();await setup.chart.journal.ready;
      if(!paper.setInitialBalance(1000))throw Error(paper.error.value);
      ${costsForm}
      ticket.querySelector('.cw-ticket-options-toggle').click();await settle();button('100%').click();await settle();
      button(cw('replayBuy')).click();await waitFor(()=>!paper.loading.value);await settle();
      if(!paper.account.position)throw Error(paper.error.value||paper.account.lastError);
      const quantity=paper.account.position.quantity,available=paper.capital.value.available,fill=JSON.parse(JSON.stringify(paper.account.entries[0]));
      const reduce=()=>[...document.querySelectorAll('.cw-ticket-position-actions button')].find(node=>node.textContent.trim()===cw('paperReduce'));
      await waitFor(()=>reduce() && !reduce().disabled);reduce().click();
      await waitFor(()=>document.querySelector('.cw-ticket-actions b'));const estimatedText=document.querySelector('.cw-ticket-actions b').textContent,estimated=Number.parseFloat(estimatedText.replaceAll(',','')),preview=paper.account.estimateClose().profit;
      if(!await paper.close(quantity/2))throw Error(paper.error.value);await setup.chart.journal.flush();
      const position=JSON.parse(JSON.stringify(paper.account.position)),stored=JSON.parse(localStorage.getItem('opentrading:paper-costs'));
      return {quantity,available,fill,estimated,estimatedText,preview,position,stored,errors};
    `)
    assert.ok(initial.quantity>0&&initial.quantity<10);assert.ok(initial.available>=-1e-7)
    assert.ok(initial.fill.price>initial.fill.execution.referencePrice);assert.equal(initial.fill.execution.referencePrice,100)
    assert.ok(initial.fill.execution.spreadCost>0&&initial.fill.execution.slippageCost>0&&initial.fill.execution.impactCost>0)
    assert.ok(Math.abs(initial.estimated-initial.preview)<.0001,JSON.stringify({estimated:initial.estimated,estimatedText:initial.estimatedText,preview:initial.preview}))
    assert.equal(initial.stored['binance:spot:BTCUSDT'].spread,.02);assert.equal(initial.stored['binance:spot:BTCUSDT'].impactDepth,10000)
    near(initial.position.entryExecution.impactCost,initial.fill.execution.impactCost/2);assert.deepEqual(initial.errors,[])
    await page.close();page=await session.page(context);assert.deepEqual(await mountWorkspace(page),[])
    const restored=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {paperJournalExport,validatePaperRecords,recordPriceCosts}=await import('/src/modules/chartWorkspace/paperJournalModel.ts');
      chartApi.quotes=async ids=>ids.map(id=>({id,price:100,updated_at:Date.now()}));
      const paper=setup.chart.paper;await paper.initialize();await setup.chart.journal.ready;
      const before=JSON.parse(JSON.stringify(paper.account.position));
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const close=[...document.querySelectorAll('.cw-ticket button')].find(node=>node.textContent.trim()===cw('paperCloseAll'));
      close.click();await waitFor(()=>!paper.loading.value);await setup.chart.journal.flush();await settle();
      if(paper.account.position)throw Error(paper.error.value||paper.account.lastError);
      const records=setup.chart.journal.records.value,exported=paperJournalExport(records);validatePaperRecords(JSON.parse(JSON.stringify(exported.records)));
      setup.bottomTab='paper';await settle();document.querySelector('.paper-list tbody button').click();await waitFor(()=>document.querySelector('.paper-detail'));await settle();
      return {before,costs:paper.costs.value,exported:JSON.parse(JSON.stringify(exported)),costsTotal:recordPriceCosts(records[0]),detail:document.querySelector('.paper-detail').textContent,balance:paper.capital.value.balance,errors};
    `)
    near(restored.before.quantity,initial.quantity/2);near(restored.before.entryExecution.impactCost,initial.position.entryExecution.impactCost)
    assert.equal(restored.costs.slippage,.01);assert.equal(restored.exported.records[0].fills.length,2)
    assert.ok(restored.costsTotal.spread>0&&restored.costsTotal.slippage>0&&restored.costsTotal.impact>0)
    assert.match(restored.detail,/成交价差成本/);assert.match(restored.detail,/图上报价/)
    const profit=restored.exported.records[0].fills.reduce((sum,fill)=>sum+fill.profit,0)
    near(restored.balance,1000+profit);assert.deepEqual(restored.errors,[])
    const backup=await page.evaluate(`return await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).exportBrowserData()`)
    const other=await session.page(await session.context())
    try{
      const imported=await other.evaluate(`
        await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).importBrowserData(JSON.stringify(input));
        const records=await (await import('/src/modules/personal/browserPaperStore.ts')).paperStore.list();
        return {records,costs:JSON.parse(localStorage.getItem('opentrading:paper-costs'))};
      `,backup)
      assert.deepEqual(imported.records,backup.records['paper-trades'])
      assert.equal(imported.costs['binance:spot:BTCUSDT'].slippage,.01)
      assert.equal(imported.costs['binance:spot:BTCUSDT'].impactDepth,10000)
    }finally{await other.close()}
  }finally{await page.close()}
})

test('replay checkpoints retain nonzero costs, pending limits and actual stop fills through layout restoration',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {paperJournalExport,validatePaperRecords}=await import('/src/modules/chartWorkspace/paperJournalModel.ts');
      const chart=setup.chart,replay=chart.replay;await replay.start(replayStart+17*60000,false,{exact:true});await chart.journal.ready;await settle();
      if(replay.error.value)throw Error(replay.error.value);
      ${costsForm}
      replay.amount.value=100;if(!replay.place(1,'market'))throw Error(replay.error.value);
      if(!replay.place(1,'limit',99)||!replay.place(1,'stop',102.5))throw Error(replay.error.value);
      await replay.step();
      if(replay.account.entries.length!==2)throw Error('Expected the market and stop entries: '+JSON.stringify(replay.account.snapshot()));
      const before=JSON.parse(JSON.stringify(replay.account.snapshot())),at=replay.now.value,snapshot=chart.snapshot();await chart.journal.flush();
      await replay.exit();chart.restore({state:JSON.parse(JSON.stringify(snapshot))});await waitFor(()=>replay.active.value&&!replay.loading.value);await settle();
      const restored=JSON.parse(JSON.stringify(replay.account.snapshot())),restoredAt=replay.now.value;
      if(!replay.account.close(replay.now.value))throw Error(replay.account.lastError);await chart.journal.flush();
      const exported=paperJournalExport(chart.journal.records.value);validatePaperRecords(JSON.parse(JSON.stringify(exported.records)));
      return {before,restored,at,restoredAt,exported:JSON.parse(JSON.stringify(exported)),errors};
    `)
    assert.equal(result.at,result.restoredAt);near(result.before.position.price,result.restored.position.price)
    assert.deepEqual(result.before.position.entryExecution,result.restored.position.entryExecution)
    assert.equal(result.restored.costs.spread,.02);assert.equal(result.restored.pendingOrders.length,1);assert.equal(result.restored.pendingOrders[0].kind,'limit')
    assert.ok(result.restored.entries[1].execution.slippageCost>0)
    assert.ok(result.exported.records.some(row=>row.fills.some(fill=>fill.exitExecution?.impactCost>0)))
    assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
