import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'
import { installVisibilityProbe } from './helpers/visibility.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout: 60_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }
async function pageAt(width, height) {
  session ??= await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  await page.viewport(width, height)
  await installVisibilityProbe(page)
  return page
}

test('native menus and indicator dialogs escape a short embedded chart without losing their controls', options, async () => {
  const page = await pageAt(1024, 600)
  try {
    const result = await page.evaluate(`
      const {createApp,h,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      const Chart=(await import('/src/components/MarketChart.vue')).default;
      await import('/src/style.css');
      const start=Date.now()-36000000,data=Array.from({length:100},(_,i)=>({time:start+i*360000,closeTime:start+(i+1)*360000,open:100,high:103,low:98,close:101,volume:10,closed:true}));
      document.querySelector('#app').style.cssText='width:380px;height:240px;margin:100px auto';
      const app=createApp({render:()=>h(Chart,{symbol:'TEST',timeframe:'1h',data,volume:false})}).use(i18n);app.mount('#app');
      const wait=async check=>{const end=performance.now()+7000;while(!check()){if(performance.now()>end)throw Error('Embedded chart did not settle: '+check);await new Promise(r=>setTimeout(r,10))}};
      const settle=async()=>{await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
      await wait(()=>!document.querySelector('.market-chart-message'));
      const trigger=document.querySelector('.vela-widget-style');trigger.click();await settle();
      const menu=document.getElementById(trigger.getAttribute('aria-controls'));await wait(()=>menu.dataset.state==='open');await settle();
      await Promise.all(menu.getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{})));
      const first=menu.querySelector('[role^="menuitem"]'),rect=first.getBoundingClientRect();
      const firstExposed=first.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2));
      const styles=await auditVisibility(menu);trigger.click();await settle();
      document.querySelector('.vela-widget-indicators').click();await wait(()=>document.querySelector('.vela-dialog[data-state="open"]'));await settle();
      const dialog=document.querySelector('.vela-dialog[data-state="open"]');
      await Promise.all(dialog.getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{})));
      const indicators=await auditVisibility(dialog);app.unmount();
      return {styles,indicators,firstExposed};
    `)
    assert.ok(result.styles.checked >= 10, JSON.stringify(result))
    assert.equal(result.firstExposed, true, JSON.stringify(result))
    assert.ok(result.indicators.checked > 0, JSON.stringify(result))
    assert.equal(result.styles.blocked.length + result.indicators.blocked.length, 0, JSON.stringify(result))
  } finally { await page.close() }
})

test('feedback inside a short dialog leaves its fields and footer actions reachable', options, async () => {
  const page = await pageAt(390, 600)
  try {
    const result = await page.evaluate(`
      const {createApp,h,ref,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      const Calendar=(await import('/src/components/chartWorkspace/WorkspaceReplayDatePicker.vue')).default;
      const Toasts=(await import('/src/components/AppToastHost.vue')).default;
      const {showFeedback}=await import('/src/app/feedback.ts');
      await import('/src/style.css');
      const app=createApp({render:()=>h('div',[h(Calendar,{open:true,value:'2026-12-04T12:00',timeZone:'Asia/Shanghai'}),h(Toasts)])}).use(i18n);app.mount('#app');
      await nextTick();await new Promise(requestAnimationFrame);
      showFeedback({id:'visible-dialog-error',kind:'error',message:'操作没有完成，请重新尝试。'.repeat(20),actionLabel:'重试',action:()=>{}});
      await nextTick();await new Promise(requestAnimationFrame);
      const result=await auditVisibility(document.querySelector('.replay-date-dialog'));
      app.unmount();return result;
    `)
    assert.equal(result.blocked.length, 0, JSON.stringify(result))
  } finally { await page.close() }
})

test('all drawing groups and the chart context menu remain visible in a short workspace', options, async () => {
  const page = await pageAt(1024, 480)
  try {
    assert.deepEqual(await mountWorkspace(page), [])
    const result = await page.evaluate(`
      const results=[];let tools=0,nativeGroups=0;
      const toolbar=document.querySelector('.cw-chart .vela-dtb');
      for(const arrow of toolbar.querySelectorAll('.vela-dtb-arrow')){
        arrow.scrollIntoView({block:'center',inline:'nearest'});await settle();arrow.click();await settle();
        const candidate=document.querySelector('.vela-dtb-flyout');
        const nativeMenu=candidate?.checkVisibility()&&candidate.querySelector('.vela-dtb-item')?candidate:null;
        const menu=nativeMenu??document.querySelector('.cw-cursor-menu,.cw-drawing-utility-menu');
        if(!menu)throw Error('Drawing menu did not open: '+arrow.outerHTML);
        const items=[...menu.querySelectorAll('.vela-dtb-item')];if(nativeMenu&&nativeGroups++<7)tools+=items.length;
        results.push({name:arrow.getAttribute('aria-label'),...await auditVisibility(menu)});
        if(nativeMenu){items[0].click();workspace.active.chart.drawings.setTool(null)}
        else document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));await settle();
      }
      const canvas=document.querySelector('.vela-cell canvas').parentElement,box=canvas.getBoundingClientRect();
      canvas.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:box.left+box.width/2,clientY:box.top+box.height/2}));
      await waitFor(()=>document.querySelector('.vela-menu[data-state="open"]'));await settle();
      const context=document.querySelector('.vela-menu[data-state="open"]');
      await Promise.all(context.getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{})));
      results.push({name:'chart context',...await auditVisibility(context)});
      app.unmount();return {results,tools,errors};
    `)
    assert.deepEqual(result.errors, [], JSON.stringify(result))
    assert.equal(result.tools, 66, JSON.stringify(result))
    assert.ok(result.results.every(row => row.checked > 0), JSON.stringify(result))
    assert.equal(result.results.filter(row => row.blocked.length).length, 0, JSON.stringify(result))
  } finally { await page.close() }
})

test('Pine completion and parameter hints stay visible when the editor pane is short', options, async () => {
  const page = await pageAt(1024, 600)
  try {
    const result = await page.evaluate(`
      const {createApp,h,nextTick}=await import('/test/helpers/vuePage.ts');
      const {monaco}=await import('/test/helpers/pineEditorPage.ts');
      const Editor=(await import('/src/components/chartWorkspace/PineEditor.vue')).default;
      const i18n=(await import('/src/i18n/index.ts')).default;await import('/src/style.css');
      const container=document.querySelector('#app');container.style.cssText='position:fixed;bottom:34px;left:20px;width:340px;height:120px;overflow:hidden';
      const app=createApp({render:()=>h(Editor,{modelValue:'',dark:false})}).use(i18n);app.mount(container);
      const wait=async check=>{const end=performance.now()+7000;while(!check()){if(performance.now()>end)throw Error('Editor popup did not settle');await new Promise(r=>setTimeout(r,10))}};
      await wait(()=>monaco.editor.getEditors().length);const editor=monaco.editor.getEditors()[0];
      const exposed=element=>{const r=element.getBoundingClientRect();return [[r.left+8,r.top+8],[r.right-8,r.bottom-8]].every(([x,y])=>element.contains(document.elementFromPoint(x,y)))};
      editor.setValue('//@version=6\\nindicator("Test")\\nx=ta.');editor.setPosition({lineNumber:3,column:6});editor.focus();
      editor.trigger('test','editor.action.triggerSuggest',{});await wait(()=>document.querySelector('.suggest-widget.visible .monaco-list-row'));await nextTick();await new Promise(requestAnimationFrame);
      const completion=exposed(document.querySelector('.suggest-widget.visible'));editor.trigger('test','hideSuggestWidget',{});
      editor.setValue('//@version=6\\nindicator("Test")\\nx=ta.ema(close,');editor.setPosition({lineNumber:3,column:16});editor.trigger('test','editor.action.triggerParameterHints',{});
      await wait(()=>{const widget=document.querySelector('.parameter-hints-widget');return widget?.textContent.includes('length')&&widget.checkVisibility({checkVisibilityCSS:true,checkOpacity:true})&&exposed(widget)});
      await nextTick();await new Promise(requestAnimationFrame);
      const parameters=exposed(document.querySelector('.parameter-hints-widget'));app.unmount();return {completion,parameters};
    `)
    assert.deepEqual(result, { completion: true, parameters: true })
  } finally { await page.close() }
})

test('indicator and asset tooltips stay inside clipped chart cards at both ends of the timeline', options, async () => {
  const page = await pageAt(1024, 720)
  try {
    const result = await page.evaluate(`
      const {createApp,h,nextTick,echarts}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;await import('/src/style.css');
      const root=document.querySelector('#app');root.style.cssText='width:340px;height:650px;margin:16px;overflow:hidden';
      const start=Date.UTC(2026,10,1),history=Array.from({length:30},(_,i)=>({timestamp:start+i*86400000,value:100+i}));
      const cases=[['IndicatorChart.vue',{indicator:{indicator_id:'TGA',name:'财政部账户',unit:'M USD',history},height:'h-48'}],
        ['market/AssetObservationChart.vue',{bars:history.map(row=>({...row,open:row.value,high:row.value+1,low:row.value-1,close:row.value,volume:1})),drawdowns:history.map(row=>({...row,value:0})),peak:129,range:'all'}]];
      const results=[];
      for(const [path,props] of cases){
        const View=(await import('/src/components/'+path)).default,app=createApp({render:()=>h(View,props)}).use(i18n);app.mount(root);
        await nextTick();await new Promise(requestAnimationFrame);
        const node=root.querySelector('[_echarts_instance_]'),chart=echarts.getInstanceByDom(node);
        for(const dataIndex of [0,29]){
          chart.dispatchAction({type:'showTip',seriesIndex:0,dataIndex});await new Promise(r=>setTimeout(r,80));
          const tooltip=node.querySelector('div[style*="z-index"]');if(!tooltip)throw Error('Tooltip missing: '+path);
          const rect=tooltip.getBoundingClientRect(),bounds=node.getBoundingClientRect();
          results.push({path,dataIndex,inside:rect.left>=bounds.left-1&&rect.right<=bounds.right+1&&rect.top>=bounds.top-1&&rect.bottom<=bounds.bottom+1});
        }
        app.unmount();
      }
      return results;
    `)
    assert.equal(result.filter(row => !row.inside).length, 0, JSON.stringify(result))
  } finally { await page.close() }
})

for (const [width, height] of [[1440, 900], [1024, 600], [1024, 480], [390, 600]]) {
  test(`nested confirmation is above its parent and long messages leave its actions reachable at ${width}x${height}`, options, async () => {
    const page = await pageAt(width, height)
    try {
      const result = await page.evaluate(`
        const {createApp,h,ref,nextTick}=await import('/test/helpers/vuePage.ts');
        const i18n=(await import('/src/i18n/index.ts')).default;
        const Confirm=(await import('/src/components/AppConfirmDialog.vue')).default;
        const Calendar=(await import('/src/components/chartWorkspace/WorkspaceReplayDatePicker.vue')).default;
        await import('/src/style.css');
        const confirmation=ref(),open=ref(true);
        const app=createApp({render:()=>h('div',[h(Confirm,{ref:confirmation}),h(Calendar,{open:open.value,value:'2026-12-04T12:00',timeZone:'Asia/Shanghai','onUpdate:open':value=>open.value=value})])}).use(i18n);
        app.mount('#app');await nextTick();await new Promise(requestAnimationFrame);
        const pending=confirmation.value.ask({title:'确认操作',message:'这是一段用于核查长内容的说明。'.repeat(100)});
        await nextTick();await new Promise(requestAnimationFrame);
        const dialog=document.querySelector('.confirm-dialog');
        const visibility=await auditVisibility(dialog),rect=dialog.getBoundingClientRect();
        const inside=rect.top>=0&&rect.bottom<=innerHeight&&rect.left>=0&&rect.right<=innerWidth;
        dialog.querySelector('button').click();await pending;await nextTick();
        const parent=await auditVisibility(document.querySelector('.replay-date-dialog'));
        app.unmount();return {visibility,inside,parent};
      `)
      assert.equal(result.inside, true, JSON.stringify(result))
      assert.deepEqual(result.visibility.blocked, [], JSON.stringify(result))
      assert.deepEqual(result.parent.blocked, [], JSON.stringify(result))
    } finally { await page.close() }
  })

  test(`workspace menus and dialogs stay reachable and do not cover a newly opened modal at ${width}x${height}`, options, async () => {
    const page = await pageAt(width, height)
    try {
      assert.deepEqual(await mountWorkspace(page), [])
      const result = await page.evaluate(`
        const results=[];
        for(const selector of ['.cw-layout','.cw-comparisons','details:has(>.cw-period-menu)','details:has(>.cw-document-actions)','.watch-options']){
          const details=document.querySelector(selector);if(!details)continue;
          details.querySelector('summary').scrollIntoView({block:'nearest',inline:'nearest'});
          details.open=true;await settle();await waitFor(()=>details.querySelector('.cw-popover-panel:popover-open'));
          const panel=details.querySelector('.cw-popover-panel');results.push({name:selector,...await auditVisibility(panel)});
          details.open=false;await settle();
        }
        if(results.length!==5)throw Error('A toolbar menu was not checked: '+JSON.stringify(results.map(row=>row.name)));
        setup.indicatorsOpen=true;await settle();const library=document.querySelector('.indicator-library');
        [...library.querySelectorAll('nav button')].find(node=>node.textContent==='指标组合').click();await settle();
        results.push({name:'indicator sets',...await auditVisibility(library)});setup.indicatorsOpen=false;await settle();
        const trigger=document.querySelector('.cw-native-tools .vela-widget-style');
        trigger.scrollIntoView({block:'nearest',inline:'nearest'});trigger.click();await settle();
        const native=document.getElementById(trigger.getAttribute('aria-controls'));
        await waitFor(()=>native.dataset.state==='open');await settle();
        const pending=setup.confirmation.ask({title:'确认操作',message:'请确认当前选择。',destructive:false});
        await settle();const nativeClosed=!native.parentElement.matches(':popover-open');
        results.push({name:'confirmation',...await auditVisibility(document.querySelector('.confirm-dialog'))});
        document.querySelector('.confirm-dialog button').click();await pending;await settle();
        setup.patternsController.show();await settle();await waitFor(()=>document.querySelector('.cw-pattern-dialog'));
        const pattern=document.querySelector('.cw-pattern-dialog');
        pattern.querySelector('[aria-label="搜索设置"]').click();await settle();
        results.push({name:'pattern settings',...await auditVisibility(pattern.querySelector('.pattern-settings'))});
        setup.patternsController.open.value=false;await settle();
        app.unmount();return {results,nativeClosed,errors};
      `)
      assert.deepEqual(result.errors, [], JSON.stringify(result))
      assert.equal(result.nativeClosed, true, JSON.stringify(result))
      assert.deepEqual(result.results.filter(row => row.blocked.length), [], JSON.stringify(result))
    } finally { await page.close() }
  })
}

test('workspace editor, tester, journal, trading settings and every alert form remain accessible in a short window', options, async () => {
  const page = await pageAt(1024, 480)
  try {
    await page.evaluate(`const {researchApi}=await import('/src/modules/research/api.ts');const {createBrowserResearchApi}=await import('/src/modules/research/browserResearch.ts');Object.assign(researchApi,createBrowserResearchApi(researchApi));`)
    assert.deepEqual(await mountWorkspace(page), [])
    const result = await page.evaluate(`
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const results=[];
      for(const label of ['pineEditor','strategyTester','paperJournal','runLogs']){
        [...document.querySelectorAll('.cw-bottom-tabs>button')].find(button=>button.textContent.includes(cw(label))).click();
        await settle();await new Promise(r=>setTimeout(r,100));
        results.push({name:label,...await auditVisibility(document.querySelector('.cw-bottom'))});
      }
      setup.bottomTab='';await settle();
      for(const section of ['capital','costs','margin']){
        await openTradingSettings(section);results.push({name:'trading '+section,...await auditVisibility(document.querySelector('.vela-dialog--settings'))});
      }
      await closeTradingSettings();
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const day=86400000,step=1800000,start=Math.floor((Date.now()-3*day)/day)*day;
      const bars=Array.from({length:144},(_,i)=>({time:start+i*step,closeTime:start+(i+1)*step,open:100,high:101,low:100,close:101,volume:1,closed:true}));
      chartApi.replayBars=chartApi.bars=async query=>{let rows=bars.filter(bar=>(query.start==null||bar.time>=query.start)&&bar.closeTime<=query.end);rows=query.start==null?rows.slice(-(query.limit??1000)):rows.slice(0,query.limit??1000);return {symbol:catalog[0],timeframe:query.timeframe,bars:rows,source:'fixture'}};
      await setup.chart.setPeriod('30');await workspace.active.chart.setMarket({data:bars});await workspace.active.chart.historyComplete();
      workspace.active.chart.renderer.applyConfig({timeScale:{timezone:'Etc/UTC'}});setup.chart.resume();
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const study=workspace.active.chart.addNativeIndicator('tpo-periodic',{inputs:{rowSize:'manual',ticksPerRow:100,blockSize:'30m',extendPoc:'forever'}});
      try{await waitFor(()=>WorkspaceRenderer.forHost(workspace.active.host).tpoSources.get(study.id)?.profiles.length)}
      catch{throw Error('TPO source did not become ready: '+JSON.stringify([...WorkspaceRenderer.forHost(workspace.active.host).tpoSources.values()].map(source=>({id:source.id,status:source.status,profiles:source.profiles.length}))))}
      await settle();
      setup.alertsController.resume();setup.alertsController.show();await settle();await waitFor(()=>document.querySelector('.price-alert-dialog'));
      const dialog=document.querySelector('.price-alert-dialog');
      dialog.querySelector('.alert-list-tools button').click();await settle();
      results.push({name:'price alert',...await auditVisibility(dialog)});
      setup.alertsController.editing.value=false;await settle();
      [...dialog.querySelectorAll('.alert-tabs button')].find(button=>button.textContent===cw('technicalAlerts')).click();await settle();
      [...dialog.querySelectorAll('.technical-alerts button')].find(button=>button.textContent.trim()===cw('technicalAdd')).click();await settle();
      const picker=[...dialog.querySelectorAll('.technical-alerts label')].find(label=>label.firstChild.textContent.trim()===cw('technicalKind')).querySelector('select');
      for(const kind of [...picker.options].map(option=>option.value)){
        picker.value=kind;picker.dispatchEvent(new Event('change',{bubbles:true}));await settle();
        results.push({name:'technical '+kind,...await auditVisibility(dialog)});
      }
      setup.alertsController.open.value=false;await settle();app.unmount();return {results,errors};
    `)
    assert.deepEqual(result.errors, [], JSON.stringify(result))
    assert.ok(result.results.length >= 13, JSON.stringify(result))
    assert.equal(result.results.filter(row => row.blocked.length).length, 0, JSON.stringify(result))
  } finally { await page.close() }
})
