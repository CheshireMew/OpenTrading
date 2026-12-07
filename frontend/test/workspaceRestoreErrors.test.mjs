import assert from 'node:assert/strict'
import test from 'node:test'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'

test('restoring a workspace keeps pattern listeners safe and crosshair support remains available',
{timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER},async()=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:35000})
  try{
    await page.evaluate(`window.messages=[];const error=console.error,warn=console.warn;console.error=(...args)=>{messages.push(args.map(String).join(' '));error(...args)};console.warn=(...args)=>{messages.push(args.map(String).join(' '));warn(...args)}`)
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {catalogSymbolIcon}=await import('/src/modules/chartWorkspace/symbolIcons.ts');
      const icons=['US','HK','NASDAQ:AAPL'].map(id=>catalogSymbolIcon(catalog,id)??null);
      const btc=catalogSymbolIcon(catalog,catalog[0].id);
      await setup.chart.setLayout('2h');await settle();
      const state=workspace.getState();
      workspace.applyState(state);await settle();
      await Promise.all(workspace.cells().map(cell=>cell.chart.ready()));await settle();
      workspace.sync.set('crosshair',true);
      const support=workspace.cells().map(cell=>cell.chart.renderer.supportsExternalCrosshair);
      for(const cell of workspace.cells())cell.chart.renderer.setExternalCrosshair(renderer().drawingBars.at(-1).time,101);
      return {icons,btc,support,messages,errors};
    `)
    assert.deepEqual(result.icons,[null,null,null]);assert.match(result.btc,/symbol-icons\/BTC$/)
    assert.deepEqual(result.support,[true,true]);assert.deepEqual(result.errors,[])
    assert.ok(!result.messages.some(message=>/event handler error|no active cell|crosshair sync/.test(message)),JSON.stringify(result.messages))
  }finally{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()}
})
