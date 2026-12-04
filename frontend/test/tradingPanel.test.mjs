import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'
import { installVisibilityProbe } from './helpers/visibility.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout: 45_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }

for (const width of [1440, 390]) test(`compact trading keeps configuration in the clickable bottom settings at ${width}px`, options, async () => {
  session ??= await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  try {
    await page.viewport(width, 700)
    await installVisibilityProbe(page)
    assert.deepEqual(await mountWorkspace(page), [])
    const initial = await page.evaluate(`
      const panel=document.querySelector('.cw-replay-floating'),rect=panel.getBoundingClientRect();
      const gear=document.querySelector('.vela-bb-settings'),g=gear.getBoundingClientRect(),bar=gear.closest('.vela-widget-bottombar').getBoundingClientRect();
      return {width:rect.width,height:rect.height,gear:{label:gear.getAttribute('aria-label'),x:g.x+g.width/2,y:g.y+g.height/2,inside:g.left>=bar.left&&g.right<=bar.right,hit:document.elementFromPoint(g.x+g.width/2,g.y+g.height/2)?.closest('button')===gear}};
    `)
    assert.ok(initial.width <= 360 && initial.height <= 54, JSON.stringify(initial))
    assert.equal(initial.gear.label, '设置')
    assert.ok(initial.gear.inside && initial.gear.hit, JSON.stringify(initial))
    await page.mouse('mousePressed', initial.gear.x, initial.gear.y, 1)
    await page.mouse('mouseReleased', initial.gear.x, initial.gear.y)
    const settings = await page.evaluate(`
      await waitFor(()=>document.querySelector('.vela-dialog--settings'));await settle();
      const title=document.querySelector('.vela-dialog--settings .vela-dialog-title').textContent;
      const audits=[];
      for(const section of ['capital','costs','margin']){await openTradingSettings(section);audits.push({section,...await auditVisibility(document.querySelector('.vela-dialog--settings'))})}
      const root=await openTradingSettings('costs'),form=root.querySelector('form'),fields=form.querySelectorAll('input[type=number]');
      ['0.12','0.24','2','1','10000'].forEach((value,index)=>{fields[index].value=value;fields[index].dispatchEvent(new Event('input',{bubbles:true}))});
      form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await waitFor(()=>root.querySelector('[role=status]'));await closeTradingSettings();
      await openTradingSettings('costs');const restored=document.querySelector('[data-trading-settings=costs] input').value;await closeTradingSettings();
      return {title,audits,restored,costs:JSON.parse(JSON.stringify(setup.chart.paper.costs.value)),errors};
    `)
    assert.equal(settings.title, '设置')
    assert.deepEqual(settings.audits.filter(row=>row.blocked.length), [], JSON.stringify(settings))
    assert.equal(settings.restored, '0.12')
    assert.equal(settings.costs.maker, .0012)
    assert.equal(settings.costs.spread, .02)
    assert.deepEqual(settings.errors, [])
    const result = await page.evaluate(`
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const panel=document.querySelector('.cw-replay-floating'),ticket=panel.querySelector('.cw-ticket');
      const options=ticket.querySelector('.cw-ticket-options-toggle');
      const kind=ticket.querySelector('.cw-ticket-kind');kind.value='stop';kind.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      const stop={height:panel.getBoundingClientRect().height,width:panel.getBoundingClientRect().width,price:!!ticket.querySelector('.cw-ticket-price input'),visibility:await auditVisibility(panel)};
      kind.value='market';kind.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      const grip=panel.querySelector('.cw-replay-grip'),before=panel.getBoundingClientRect().y;
      grip.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));await settle();const moved=panel.getBoundingClientRect().y-before;
      options.click();await settle();const expanded=await auditVisibility(panel);
      const configuration=[...ticket.querySelectorAll('button')].some(button=>[cw('paperCosts'),cw('paperMarginSettings'),cw('paperTotalCapital')].includes(button.textContent.trim()));
      const preset=[...ticket.querySelectorAll('.cw-ticket-allocation button')].find(button=>button.textContent==='25%');preset.click();await settle();
      const allocation={amount:setup.chart.paper.amount.value,expected:Number((setup.chart.paper.capital.value.available*.25).toFixed(8)),collapsed:!ticket.querySelector('.cw-ticket-options-panel')};
      setup.chart.paper.account.trades.push({side:1,quantity:1,entry:100,exit:101,profit:1,exitedAt:Date.now(),reason:'close'});await settle();
      const afterTrade={height:panel.getBoundingClientRect().height,results:!!panel.querySelector('.cw-replay-results')};
      options.click();await settle();ticket.querySelector('.cw-ticket-history').click();await settle();
      const history={shown:!!panel.querySelector('.cw-replay-trades'),visibility:await auditVisibility(panel)};
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='en';await settle();
      document.querySelector('.vela-bb-settings').click();await settle();const english={label:document.querySelector('.vela-bb-settings').getAttribute('aria-label'),title:document.querySelector('.vela-dialog--settings .vela-dialog-title').textContent};
      app.unmount();return {stop,moved,expanded,configuration,allocation,afterTrade,history,english,errors};
    `)
    assert.ok(result.stop.price && result.stop.width <= 360 && result.stop.height <= 96, JSON.stringify(result))
    assert.equal(result.stop.visibility.blocked.length + result.expanded.blocked.length + result.history.visibility.blocked.length, 0, JSON.stringify(result))
    assert.ok(Math.abs(result.moved - 10) < 1, JSON.stringify(result))
    assert.equal(result.configuration, false)
    assert.equal(result.allocation.amount, result.allocation.expected)
    assert.equal(result.allocation.collapsed, true)
    assert.ok(result.afterTrade.height <= 54 && !result.afterTrade.results, JSON.stringify(result))
    assert.equal(result.history.shown, true)
    assert.deepEqual(result.english, {label:'Settings',title:'Settings'})
    assert.deepEqual(result.errors, [])
  } finally { await page.close() }
})
