import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'
import { auditControlAlignment } from './helpers/controlAlignment.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout: 90_000, skip: !process.env.OPENTRADING_TEST_BROWSER }

test('control alignment waits for moving labels without waiting for unrelated paused animations', options, async () => {
  session ??= await browserSession({ publicSite: false })
  const page = await session.page(await session.context(), { evaluateTimeout: 1500 })
  try {
    await page.evaluate(`
      document.querySelector('#app').innerHTML='<div id="alignment-fixture"><div id="decoration"></div><button type="button"><span>Centered label</span></button></div>';
      const button=document.querySelector('button');
      button.style.cssText='display:inline-flex;align-items:center;justify-content:center;width:180px;height:50px;padding:0;border:1px solid;font:14px/20px Arial';
      const decoration=document.querySelector('#decoration').animate([{opacity:0},{opacity:1}],{duration:60000});
      decoration.pause();
      document.querySelector('button span').animate([{transform:'translateY(12px)'},{transform:'translateY(0)'}],{duration:240,fill:'forwards'});
    `)
    const aligned = await auditControlAlignment(page, '#alignment-fixture')
    assert.equal(aligned.buttonsChecked, 1)
    assert.deepEqual(aligned.issues, [])
    await page.evaluate(`document.querySelector('button span').getAnimations().forEach(animation=>animation.cancel());document.querySelector('button span').style.transform='translateY(8px)'`)
    const shifted = await auditControlAlignment(page, '#alignment-fixture')
    assert.equal(shifted.issues.length, 1, 'a stable but misaligned label must still fail the audit')
  } finally { await page.close() }
})

for (const [width, language] of [[1440, 'zh-CN'], [390, 'zh-CN'], [1440, 'en']]) {
  test(`selected text stays centered in workspace panels and settings at ${width}px ${language}`, options, async () => {
    session ??= await browserSession({ publicSite: false })
    // This case opens the editor and audits 37 surfaces; its browser evaluation
    // budget must fit the 90-second case budget on a cold CI machine.
    const page = await session.page(await session.context(), { evaluateTimeout: 45_000 })
    const inspected = []
    const inspect = async (name, action = '', selector = 'body') => {
      try {
        if (action) await page.evaluate(action)
        const result = await auditControlAlignment(page, selector)
        inspected.push({ name, measured: result.measured, buttons: result.buttonsChecked, components: result.fields.map(field=>field.component), labels: result.fields.map(field => field.label) })
        assert.deepEqual(result.issues, [], JSON.stringify({ name, issues: result.issues }))
        return result
      } catch (cause) { throw new Error(`Control alignment at ${name}: ${cause.message}`, { cause }) }
    }
    try {
      await page.viewport(width, 900)
      await page.evaluate(`
        const {researchApi}=await import('/src/modules/research/api.ts');
        const {createBrowserResearchApi}=await import('/src/modules/research/browserResearch.ts');
        Object.assign(researchApi,createBrowserResearchApi(researchApi));
      `)
      assert.deepEqual(await mountWorkspace(page), [])
      await page.evaluate(`(await import('/src/i18n/index.ts')).default.global.locale.value=input;await settle()`, language)
      await page.evaluate(`
        for(const symbol of [...catalog,...setup.symbols])if(symbol.market==='spot')symbol.metadata.custom_timeframes={s:299,m:1440,h:24,d:365,w:52,M:12};
        setup.layouts=[{id:'default',name:'Layout A',version:1,data:{}},{id:'other',name:'Layout B',version:1,data:{}}];
        setup.scripts=[{id:'alignment',name:'Alignment',version:1,updated_at:Date.now(),data:{source:'//@version=6\\nstrategy("Alignment")\\nmode = input.string("SMA", "Average", options=["SMA", "EMA"])'}}];
        setup.scriptId='alignment';await setup.openScript();
        await settle();
      `)
      await inspect('chart toolbar and watchlist')
      const trade = await inspect('docked market order and order book', `setup.toggleBook();setup.toggleTrading();await settle()`)
      const orderType=trade.fields.find(field=>field.label===(language==='zh-CN'?'委托方式':'Order type'))
      assert.ok(orderType)
      const amountInset=await page.evaluate(`const style=getComputedStyle(document.querySelector('.cw-trading-docked .cw-quantity-input input'));return parseFloat(style.paddingLeft)+parseFloat(style.borderLeftWidth)`)
      assert.ok(Math.abs(orderType.inset-amountInset)<1,JSON.stringify({orderType,amountInset}))
      if (width === 1440 && language === 'zh-CN' && process.env.OPENTRADING_TEST_ARTIFACTS) {
        const clip = await page.evaluate(`const r=document.querySelector('.cw-trading-docked').getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,scale:2}`)
        const screenshot = await page.command('Page.captureScreenshot', { format: 'png', clip })
        await writeFile(path.join(process.env.OPENTRADING_TEST_ARTIFACTS, 'aligned-trading.png'), Buffer.from(screenshot.data, 'base64'))
      }
      for (const kind of ['limit', 'stop', 'market']) await inspect(`order type ${kind}`, `
        const field=document.querySelector('.cw-ticket-kind');field.value='${kind}';field.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      `)
      await page.evaluate(`document.querySelector('.watch-close').click();await settle()`)

      for (const section of ['capital', 'costs', 'margin']) {
        await inspect(`paper settings ${section}`, `await openTradingSettings('${section}');await settle()`)
      }
      await inspect('cross margin fields', `const field=document.querySelector('[data-trading-settings=margin] select');field.value='cross';field.dispatchEvent(new Event('change',{bubbles:true}));await settle()`)
      await page.evaluate(`await closeTradingSettings();await settle()`)

      for (const type of ['ema', 'rsi', 'volume']) {
        await inspect(`native indicator ${type}`, `
          window.auditStudy=workspace.active.chart.addNativeIndicator('${type}');await settle();
          renderer().openIndicatorSettings(auditStudy.id);await waitFor(()=>document.querySelector('.vela-ind-dialog'));await settle();
        `)
        await page.evaluate(`workspace.active.chart.renderer.closeDialogs();auditStudy.remove();await settle()`)
      }
      await inspect('comparison display modes', `await setup.chart.comparisons.add(catalog[1].id);await settle();document.querySelector('.cw-comparisons > summary').click();await settle()`)
      await page.evaluate(`document.querySelector('.cw-comparisons > summary').click();await settle()`)
      await inspect('custom interval unit', `document.querySelector('.cw-periods summary').click();await settle();document.querySelector('[data-add-custom-period]').click();await settle()`)
      await page.evaluate(`document.querySelector('.cw-periods summary').click();await settle()`)

      const priceSettings=await inspect('price alert conditions and frequency', `
        setup.alertsController.resume();setup.alertsController.show();await waitFor(()=>document.querySelector('.price-alert-dialog'));await settle();
        const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
        document.querySelector('.alert-header-actions button[aria-label="'+cw('alertSettings')+'"]').click();await settle();
      `)
      assert.ok(priceSettings.measured>=2,JSON.stringify(priceSettings))
      await page.evaluate(`setup.alertsController.open.value=false;await settle()`)
      await inspect('technical alert conditions', `
        setup.alertsController.show();await settle();const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
        const button=key=>[...document.querySelectorAll('.price-alert-dialog button')].find(node=>node.textContent.trim()===cw(key));
        button('technicalAlerts').click();await settle();button('technicalAdd').click();await settle();
      `)
      for (const kind of ['footprint', 'pine', 'strategy', 'conditions']) await inspect(`technical alert ${kind}`, `
        const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
        const field=[...document.querySelectorAll('.technical-alerts label')].find(node=>node.firstChild.textContent.trim()===cw('technicalKind')).querySelector('select');
        field.value='${kind}';field.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      `)
      for (const type of ['renko', 'range', 'linebreak', 'kagi', 'pnf', 'heikinashi']) await inspect(`technical chart calculation ${type}`, `
        const field=document.querySelector('.calculation-fields > label select');field.value='${type}';field.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      `)
      await inspect('combined alert conditions and trendline selection', `
        const chart=workspace.active.chart,timeline=chart.renderer.get('opentrading.priceTimeline');
        chart.drawings.add('trendline',{anchors:[timeline.pointAt(1,100),timeline.pointAt(2,101)]});
        const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
        [...document.querySelectorAll('.technical-alerts button')].find(node=>node.textContent.trim()===cw('technicalAddCondition')).click();
        const field=[...document.querySelectorAll('.technical-alerts label')].find(node=>node.firstChild.textContent.trim()===cw('technicalRight')).querySelector('select');
        field.value='trendline';field.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      `)
      await page.evaluate(`setup.alertsController.open.value=false;await settle()`)
      await inspect('TPO alert profile and level selection', `
        const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
        window.auditOriginalBars=chartApi.bars;window.auditOriginalReplayBars=chartApi.replayBars;
        const day=86400000,start=Math.floor((Date.now()-2*day)/day)*day,samples=[],parents=[];
        for(let date=0;date<2;date++)for(let index=0;index<24;index++){
          const time=start+date*day+index*300000;samples.push({time,closeTime:time+300000,open:100,high:102,low:99,close:101,volume:1,closed:true});
        }
        for(let date=0;date<2;date++)for(let index=0;index<2;index++){
          const time=start+date*day+index*3600000;parents.push({time,closeTime:time+3600000,open:100,high:102,low:99,close:101,volume:12,closed:true});
        }
        chartApi.replayBars=chartApi.bars=async query=>({symbol:catalog[0],timeframe:query.timeframe,source:'fixture',bars:samples.filter(bar=>bar.time>=(query.start??0)&&bar.closeTime<=query.end).slice(0,query.limit??1000)});
        const chart=workspace.active.chart;await chart.setMarket({data:parents});await chart.historyComplete();
        chart.renderer.applyConfig({timeScale:{timezone:'Etc/UTC'},chartTypes:{tpo:{rowSize:'manual',ticksPerRow:100,blockSize:'30m',session:'custom',session1StartHour:0,session1StartMinute:0,session1EndHour:2,session1EndMinute:0}}});workspace.active.setPriceStyle('tpo');setup.chart.resume();
        await waitFor(()=>renderer().tpoData?.profiles.length);setup.alertsController.show();await settle();
        const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
        const button=key=>[...document.querySelectorAll('.price-alert-dialog button')].find(node=>node.textContent.trim()===cw(key));
        button('technicalAlerts').click();await settle();button('technicalAdd').click();await settle();
        const field=[...document.querySelectorAll('.technical-alerts label')].find(node=>node.firstChild.textContent.trim()===cw('technicalKind')).querySelector('select');
        if(!field.querySelector('option[value=tpo]'))throw Error('TPO settings were not exposed');
        field.value='tpo';field.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      `)
      await page.evaluate(`setup.alertsController.open.value=false;workspace.active.setPriceStyle('candles');setup.chart.pause();const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');chartApi.bars=auditOriginalBars;chartApi.replayBars=auditOriginalReplayBars;await settle()`)

      await inspect('pattern search settings', `
        setup.patternsController.show();await waitFor(()=>document.querySelector('.cw-pattern-dialog'));await settle();
        const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
        document.querySelector('.pattern-actions button[aria-label="'+cw('patternSettings')+'"]').click();await settle();
      `)
      await page.evaluate(`setup.patternsController.open.value=false;await settle()`)
      await inspect('add to research watchlist', `
        const {researchApi}=await import('/src/modules/research/api.ts');await researchApi.createWatchlist({name:'Alignment'});
        const {createApp,h}=await import('/test/helpers/vuePage.ts'),i18n=(await import('/src/i18n/index.ts')).default;
        const Add=(await import('/src/components/research/AddToResearchButton.vue')).default;
        window.auditAddHost=document.createElement('div');document.body.append(auditAddHost);
        window.auditAddApp=createApp({render:()=>h(Add,{symbol:'BTC/USDT',displayName:'BTC',assetClass:'crypto'})}).use(i18n).use(vm.$router);
        auditAddApp.mount(auditAddHost);await settle();auditAddHost.querySelector('button').click();
        await waitFor(()=>document.querySelector('.research-add-dialog select')&&!document.querySelector('.research-add-dialog select').disabled);await settle();
      `)
      await page.evaluate(`auditAddApp.unmount();auditAddHost.remove();await settle()`)
      await inspect('paper journal filters', `setup.bottomTab='paper';await settle()`)
      await inspect('Pine editor script selector', `setup.bottomTab='editor';await settle()`)
      await inspect('strategy tester and past runs', `setup.bottomTab='tester';await waitFor(()=>document.querySelector('.pine-history'));await settle()`)
      await inspect('strategy input option fields', `
        const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
        [...document.querySelectorAll('.tester-properties button')].find(node=>node.textContent.trim()===cw('scriptInputs')).click();
        await waitFor(()=>document.querySelector('.tester-inputs select'));await settle();
      `)
      await inspect('past run status filters', `document.querySelector('.pine-history-bar button').click();await settle()`)
      await page.evaluate(`setup.bottomTab='';await settle()`)
      await inspect('replay speed and step', `setup.chart.replay.open.value=true;await settle()`)
      await inspect('replay date and timezone', `
        const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
        document.querySelector('.cw-replay-bar button[aria-label="'+cw('replayDate')+'"]').click();await waitFor(()=>document.querySelector('.replay-date-dialog'));await settle();
      `)
      assert.deepEqual(await page.evaluate(`return errors`), [])
      console.log('Workspace text alignment audit:', JSON.stringify({ width, language, surfaces: inspected.length, selects: inspected.reduce((sum, row) => sum + row.measured, 0), buttonLabels: inspected.reduce((sum,row)=>sum+row.buttons,0),components:[...new Set(inspected.flatMap(row=>row.components))] }))
    } finally {
      await page.evaluate(`app?.unmount();await settle()`).catch(() => {})
      await page.close()
    }
  })
}

for (const [width, language] of [[1440, 'zh-CN'], [390, 'zh-CN'], [1440, 'en']]) {
  test(`isolated price-alert fields and replay transport labels align at ${width}px ${language}`, options, async () => {
    session ??= await browserSession({ publicSite: false })
    const page = await session.page(await session.context())
    try {
      await page.viewport(width, 900)
      await page.evaluate(`
        const {researchApi}=await import('/src/modules/research/api.ts');
        const {createBrowserResearchApi}=await import('/src/modules/research/browserResearch.ts');
        Object.assign(researchApi,createBrowserResearchApi(researchApi));
      `)
      assert.deepEqual(await mountWorkspace(page), [])
      await page.evaluate(`
        (await import('/src/i18n/index.ts')).default.global.locale.value=input;
        setup.alertsController.resume();
        setup.alertsController.edit({id:'alignment-alert',version:1,symbol:catalog[0].name,name:'Alignment',metric:'price',operator:'crosses',threshold:100,
          enabled:true,cooldownMinutes:1,notificationChannels:['in_app'],configuration:{chartSymbolId:catalog[0].id,once:true}});await settle();
      `, language)
      const alert = await auditControlAlignment(page, '.price-alert-dialog')
      assert.ok(alert.measured >= 2, JSON.stringify(alert))
      assert.deepEqual(alert.issues, [])
      await page.evaluate(`
        app.unmount();await settle();
        const {createApp,h,ref,reactive,nextTick}=await import('/test/helpers/vuePage.ts');
        const i18n=(await import('/src/i18n/index.ts')).default;
        const Controls=(await import('/src/components/chartWorkspace/WorkspaceReplayControls.vue')).default;
        const r={open:ref(true),active:ref(true),picking:ref(false),loading:ref(false),playing:ref(false),ended:ref(false),processing:ref(false),
          speed:ref(1),now:ref(Date.now()),sourceStep:ref('1m'),stepInterval:ref('source'),stepOptions:ref(['1m','1h']),synchronized:ref(false),amount:ref(1000),
          symbol:ref(catalog[0]),hasOrder:ref(false),error:ref(''),costError:ref(''),costs:ref({maker:0,taker:0,funding:false}),margin:ref({mode:'cash',leverage:1,maintenance:.005}),
          capital:ref({initial:100000,available:100000}),account:reactive({realized:0,unrealized:0,trades:[],pendingOrders:[],funding:[],fees:0})};
        window.auditReplayHost=document.createElement('div');auditReplayHost.style.cssText='position:fixed;inset:0;pointer-events:none';document.body.append(auditReplayHost);
        window.auditReplayApp=createApp({render:()=>h(Controls,{controller:r,paper:r,orders:{},host:auditReplayHost,
          geometry:{left:0,right:innerWidth,top:0,bottom:900},timeZone:'Asia/Shanghai',dateOpen:false,orderError:'',visible:true})}).use(i18n);
        auditReplayApp.mount('#app');await nextTick();await new Promise(requestAnimationFrame);
      `)
      const replay = await auditControlAlignment(page, '.cw-replay-floating')
      assert.ok(replay.measured >= 3, JSON.stringify(replay))
      assert.deepEqual(replay.issues, [])
    } finally {
      await page.evaluate(`window.auditReplayApp?.unmount();window.app?.unmount();document.querySelector('#app')?.replaceChildren();await new Promise(requestAnimationFrame)`).catch(() => {})
      await page.close()
    }
  })
}
