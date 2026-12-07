import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'
import { installVisibilityProbe } from './helpers/visibility.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout: 45_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }

for (const width of [1440, 390]) test(`docked trading follows the active chart, remembers its toggle, and keeps settings usable at ${width}px`, options, async () => {
  session ??= await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  try {
    await page.viewport(width, 700)
    await installVisibilityProbe(page)
    assert.deepEqual(await mountWorkspace(page), [])
    const initial = await page.evaluate(`
      const panel=document.querySelector('.cw-trading-controls'),toggle=document.querySelector('.cw-trading-toggle'),button=toggle.getBoundingClientRect();
      const gear=document.querySelector('.vela-bb-settings'),g=gear.getBoundingClientRect(),bar=gear.closest('.vela-widget-bottombar').getBoundingClientRect();
      return {hidden:!panel.checkVisibility(),bookHidden:!document.querySelector('.cw-book').checkVisibility(),label:toggle.textContent.trim(),pressed:toggle.getAttribute('aria-pressed'),floating:document.querySelectorAll('.cw-chart .cw-replay-floating').length,
        toggleVisible:button.left>=0&&button.right<=innerWidth&&toggle.contains(document.elementFromPoint(button.x+button.width/2,button.y+button.height/2)),
        gear:{label:gear.getAttribute('aria-label'),x:g.x+g.width/2,y:g.y+g.height/2,inside:g.left>=bar.left&&g.right<=bar.right,hit:document.elementFromPoint(g.x+g.width/2,g.y+g.height/2)?.closest('button')===gear}};
    `)
    assert.equal(initial.hidden,true);assert.equal(initial.bookHidden,true);assert.equal(initial.label,'模拟交易');assert.equal(initial.pressed,'false');assert.equal(initial.floating,0)
    assert.equal(initial.toggleVisible,true)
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
    const docking=await page.evaluate(`
      document.querySelector('.cw-book-toggle').click();await settle();
      if(setup.compactWorkspace){document.querySelector('.watch-close').click();await settle()}
      const toggle=document.querySelector('.cw-trading-toggle');toggle.scrollIntoView({block:'nearest',inline:'nearest'});toggle.click();await settle();
      const panel=document.querySelector('.cw-trading-docked'),rect=panel.getBoundingClientRect(),book=document.querySelector('.cw-book').getBoundingClientRect();
      const first=workspace.active;await setup.chart.setLayout('2h');const second=workspace.cells().find(cell=>cell.id!==first.id);
      workspace.setActiveCell(second.id);await setup.chart.selectSymbol(catalog[1].id);await settle();
      const eth=panel.querySelector('.cw-trading-heading').textContent;
      workspace.setActiveCell(first.id);await settle();const btc=panel.querySelector('.cw-trading-heading').textContent;
      const saved=setup.panels.snapshot();setup.panels.restore({...saved,tradingOpen:false});await settle();const hidden=!panel.checkVisibility();
      setup.panels.restore(saved);await settle();const restored=panel.checkVisibility();
      panel.querySelector('.cw-trading-heading button').click();await settle();const close=!panel.checkVisibility()&&toggle.getAttribute('aria-pressed')==='false';
      toggle.click();await settle();document.querySelector('.watch-close').click();await settle();const sidebarHidden=!panel.checkVisibility();
      toggle.click();await settle();
      const type=panel.querySelector('.cw-ticket-kind').getBoundingClientRect(),amount=panel.querySelector('.cw-quantity-field').getBoundingClientRect(),
        sell=panel.querySelector('.cw-replay-sell').getBoundingClientRect(),buy=panel.querySelector('.cw-replay-buy').getBoundingClientRect();
      return {docked:panel.parentElement.classList.contains('cw-trading-dock'),aboveBook:rect.bottom<=book.top+1,bookHeight:book.height,width:rect.width,height:rect.height,
        eth,btc,saved:saved.tradingOpen,hidden,restored,close,sidebarHidden,reopened:panel.checkVisibility()&&toggle.getAttribute('aria-pressed')==='true',
        rows:Math.abs(type.top-amount.top)<1&&Math.abs(sell.top-buy.top)<1&&sell.top>=type.bottom,
        tickets:document.querySelectorAll('.cw-ticket').length,overlays:document.querySelectorAll('.cw-chart .cw-trading-controls').length,visibility:await auditVisibility(panel),errors};
    `)
    assert.equal(docking.docked,true);assert.equal(docking.aboveBook,true);assert.ok(docking.width<=360&&docking.height<=150,JSON.stringify(docking))
    assert.ok(docking.bookHeight>=220,JSON.stringify(docking))
    assert.match(docking.eth,/ETH\/USDT/);assert.match(docking.btc,/BTC\/USDT/)
    assert.ok(docking.saved&&docking.hidden&&docking.restored&&docking.close&&docking.sidebarHidden&&docking.reopened,JSON.stringify(docking))
    assert.equal(docking.rows,true);assert.equal(docking.tickets,1);assert.equal(docking.overlays,0);assert.deepEqual(docking.visibility.blocked,[]);assert.deepEqual(docking.errors,[])
    if(width===1440&&process.env.OPENTRADING_TEST_ARTIFACTS)await writeFile(path.join(process.env.OPENTRADING_TEST_ARTIFACTS,'trading-sidebar.png'),await page.screenshot())
    const result = await page.evaluate(`
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const panel=document.querySelector('.cw-trading-docked'),ticket=panel.querySelector('.cw-ticket');
      const options=ticket.querySelector('.cw-ticket-options-toggle');
      const kind=ticket.querySelector('.cw-ticket-kind');kind.value='stop';kind.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      const stop={height:panel.getBoundingClientRect().height,width:panel.getBoundingClientRect().width,price:!!ticket.querySelector('.cw-ticket-price input'),visibility:await auditVisibility(panel)};
      kind.value='market';kind.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      const draggable=!!panel.querySelector('.cw-replay-grip');
      options.click();await settle();const expanded=await auditVisibility(panel);
      const configuration=[...ticket.querySelectorAll('button')].some(button=>[cw('paperCosts'),cw('paperMarginSettings'),cw('paperTotalCapital')].includes(button.textContent.trim()));
      const preset=[...ticket.querySelectorAll('.cw-ticket-allocation button')].find(button=>button.textContent==='25%');preset.click();await settle();
      const allocation={amount:setup.chart.paper.amount.value,expected:Number((setup.chart.paper.capital.value.available*.25).toFixed(8)),collapsed:!ticket.querySelector('.cw-ticket-options-panel')};
      setup.chart.paper.account.trades.push({side:1,quantity:1,entry:100,exit:101,profit:1,exitedAt:Date.now(),reason:'close'});await settle();
      const afterTrade={height:panel.getBoundingClientRect().height,results:!!panel.querySelector('.cw-replay-results')};
      options.click();await settle();ticket.querySelector('.cw-ticket-history').click();await settle();
      const history={shown:!!panel.querySelector('.cw-replay-trades'),visibility:await auditVisibility(panel)};
      document.querySelector('.watch-close').click();await settle();
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='en';await settle();
      document.querySelector('.vela-bb-settings').click();await settle();const english={label:document.querySelector('.vela-bb-settings').getAttribute('aria-label'),title:document.querySelector('.vela-dialog--settings .vela-dialog-title').textContent};
      app.unmount();return {stop,draggable,expanded,configuration,allocation,afterTrade,history,english,errors};
    `)
    assert.ok(result.stop.price && result.stop.width <= 360 && result.stop.height <= 240, JSON.stringify(result))
    assert.equal(result.stop.visibility.blocked.length + result.expanded.blocked.length + result.history.visibility.blocked.length, 0, JSON.stringify(result))
    assert.equal(result.draggable,false)
    assert.equal(result.configuration, false)
    assert.equal(result.allocation.amount, result.allocation.expected)
    assert.equal(result.allocation.collapsed, true)
    assert.ok(result.afterTrade.height <= 150 && !result.afterTrade.results, JSON.stringify(result))
    assert.equal(result.history.shown, true)
    assert.deepEqual(result.english, {label:'Settings',title:'Settings'})
    assert.deepEqual(result.errors, [])
  } finally { await page.close() }
})
