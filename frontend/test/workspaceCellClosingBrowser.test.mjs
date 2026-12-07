import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

let browser
after(async () => { await browser?.close() })
const options = { timeout: 60_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }
const inspect = `
  const cell=workspace.active;
  return {id:cell.id,symbol:cell.symbol,timeframe:cell.timeframe,style:cell.priceStyle,
    inputs:cell.chart.indicators().find(h=>h.nativeType==='ema')?.inputValues(),drawings:cell.chart.drawings.toJSON(),
    scale:(await import('/src/modules/chartWorkspace/chartPresentation.ts')).WorkspaceRenderer.forHost(cell.host).readFeature('opentrading.priceScale')?.range};
`

test('closing either dual-chart view keeps the other live chart and its settings, then reopens as that single chart', options, async () => {
  browser ??= await browserSession()
  for (const closed of ['c1', 'c2']) {
    const context = await browser.context()
    let page = await browser.page(context)
    try {
      await mountWorkspace(page, { persistDocuments: true })
      const result = await page.evaluate(`
        await setup.chart.setLayout('2h');await Promise.all(workspace.cells().map(cell=>cell.chart.ready()));await settle();
        const [left,right]=workspace.cells();
        await setup.chart.selectSymbol('binance:spot:ETHUSDT',right.id);await setup.chart.setPeriod('240',right.id);
        right.setPriceStyle('line');
        for(const cell of workspace.cells()){
          cell.chart.addNativeIndicator('ema',{inputs:{color:'#f5a623',additionalLines:JSON.stringify([{id:'slow',length:60,color:'#9b6dff',offset:0,width:2,visible:true}])}});
          cell.chart.drawings.add('hline',{anchors:[{time:Date.UTC(2026,0,1),price:cell===right?201:101}]});
        }
        await settle();
        const survivor=workspace.cells().find(cell=>cell.id!==input),original=survivor.chart;
        workspace.setActiveCell(survivor.id);
        const before=await (async()=>{${inspect}})();
        if(input==='c2')workspace.setActiveCell(input);
        const activeBefore=workspace.active.id,button=document.querySelector('.cw-chart-close[data-cell-id="'+input+'"]');
        const bounds=button.getBoundingClientRect(),parent=workspace.cell(input).host.getBoundingClientRect();
        const inCorner=bounds.width>=32&&bounds.height>=32&&Math.abs(parent.right-bounds.right)<=8&&Math.abs(bounds.top-parent.top)<=8;
        const hittable=document.elementFromPoint(bounds.left+bounds.width/2,bounds.top+bounds.height/2)?.closest('.cw-chart-close')===button;
        button.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true,pointerType:'mouse'}));
        const activationPreserved=workspace.active.id===activeBefore;
        button.click();await waitFor(()=>workspace.cells().length===1&&!setup.chart.closingChart.value);await settle();
        const after=await (async()=>{${inspect}})();
        await setup.layoutsController.saveNow(true);
        return {before,after,sameChart:workspace.active.chart===original,inCorner,hittable,activationPreserved,
          buttons:document.querySelectorAll('.cw-chart-close').length,single:setup.chart.layout.value==='1',errors};
      `, closed)
      assert.deepEqual(result.after, result.before)
      assert.deepEqual({ ...result, before: undefined, after: undefined }, { before: undefined, after: undefined, sameChart: true, inCorner: true, hittable: true, activationPreserved: true, buttons: 0, single: true, errors: [] })
      await page.close(); page = await browser.page(context)
      await mountWorkspace(page, { persistDocuments: true })
      assert.deepEqual(await page.evaluate(inspect), result.before)
      assert.equal(await page.evaluate('return document.querySelectorAll(".cw-chart-close").length;'), 0)
    } finally { await page.close() }
  }
})

test('closing one of six charts retains the other five, saves the reduced layout and can continue down to one', options, async () => {
  browser ??= await browserSession()
  const context = await browser.context()
  let page = await browser.page(context)
  try {
    await mountWorkspace(page, { persistDocuments: true })
    const result = await page.evaluate(`
      await setup.chart.setLayout('g2x3');await Promise.all(workspace.cells().map(cell=>cell.chart.ready()));await settle();
      const original=workspace.cells(),expected=original.filter(cell=>cell.id!=='c3').map(cell=>cell.id);
      workspace.setActiveCell('c2');
      const button=document.querySelector('.cw-chart-close[data-cell-id=c3]');
      button.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true,pointerType:'mouse'}));button.click();
      await waitFor(()=>workspace.cells().length===5&&!setup.chart.closingChart.value);await settle();
      const cells=workspace.cells(),grid=cells[0].host.parentElement.getBoundingClientRect();
      const area=cells.reduce((sum,cell)=>{const bounds=cell.host.getBoundingClientRect();return sum+bounds.width*bounds.height},0)/(grid.width*grid.height);
      await setup.layoutsController.saveNow(true);
      return {ids:cells.map(cell=>cell.id),expected,live:cells.every(cell=>original.find(before=>before.id===cell.id)?.chart===cell.chart),
        active:workspace.active.id,filled:area>.97,buttons:document.querySelectorAll('.cw-chart-close').length,
        caption:document.querySelector('.cw-layout summary').textContent,errors};
    `)
    assert.deepEqual(result.ids, result.expected)
    assert.equal(result.live, true); assert.equal(result.active, 'c2'); assert.equal(result.filled, true)
    assert.equal(result.buttons, 5); assert.match(result.caption, /5/); assert.deepEqual(result.errors, [])
    await page.close(); page = await browser.page(context)
    await mountWorkspace(page, { persistDocuments: true })
    assert.deepEqual(await page.evaluate('return workspace.cells().map(cell=>cell.id);'), result.expected)
    const final = await page.evaluate(`
      const counts=[];
      while(workspace.cells().length>1){
        document.querySelector('.cw-chart-close[data-cell-id="'+workspace.cells()[0].id+'"]').click();
        const count=workspace.cells().length;await waitFor(()=>workspace.cells().length<count&&!setup.chart.closingChart.value);await settle();counts.push(workspace.cells().length);
      }
      const last=workspace.active.id;await setup.chart.closeChart(last);await settle();
      return {counts,last,count:workspace.cells().length,buttons:document.querySelectorAll('.cw-chart-close').length,errors};
    `)
    assert.deepEqual(final, { counts: [4, 3, 2, 1], last: result.expected.at(-1), count: 1, buttons: 0, errors: [] })
  } finally { await page.close() }
})
