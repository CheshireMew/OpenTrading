import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { writeFile } from 'node:fs/promises'
import { browserSession } from './helpers/browserSession.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout: 45_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }
const prepare = `
  const {createApp,h,ref,KeepAlive,nextTick}=await import('/test/helpers/vuePage.ts');
  const {Chart}=await import('/src/utils/chartJsRuntime.ts');Chart.defaults.animation=false;
  const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
  window.theme=(await import('/src/composables/useTheme.ts')).useTheme().theme;theme.value='dark';
  const {toolsApi}=await import('/src/modules/tools/api.ts');
  const {marketCatalogApi,marketLiveApi,marketInsightApi}=await import('/src/modules/market/api.ts');
  const config={symbol:'BTC/USDT',amount:100,start_date:input.startDate,investment_time:'00:00',timezone:'Asia/Shanghai',strategy:'standard',strategy_params:{multiplier:2}};
  localStorage.setItem('opentrading_page_snapshot:tools:dca',JSON.stringify({version:2,savedAt:Date.now(),data:{config}}));
  localStorage.setItem('opentrading:layout:dca','results');
  const contract={dca_defaults:{...config,start_date:''},dca_multiplier_default:2,dca_max_days:3650,dca_strategies:['standard','ema_deviation','rsi_dynamic','ahr999','fear_greed','value_averaging']};
  toolsApi.getContract=()=>input.deferContract?new Promise(resolve=>{window.releaseContract=()=>resolve(contract)}):Promise.resolve(contract);
  marketCatalogApi.getSymbols=async()=>[{symbol:'BTC/USDT',name:'BTC/USDT',asset_class:'crypto',currency:'USDT',market:'CRYPTO'}];
  window.marketRequests=[];
  marketLiveApi.getRealtime=()=>{const response={current_price:123,status:'fresh',indicators:{rsi:42}};
    return input.deferMarket?new Promise(resolve=>marketRequests.push(()=>resolve(response))):Promise.resolve(response)};
  marketInsightApi.getIndicators=async()=>[{indicator_id:'FEAR_GREED',current_value:40}];
  window.calls=[];window.pending=[];
  toolsApi.runSimulation=(body,signal)=>{calls.push(structuredClone(body));return new Promise(resolve=>pending.push({body:structuredClone(body),signal,resolve}))};
  window.complete=()=>{const job=pending.shift(),amount=job.body.amount,first=Date.parse(job.body.start_date);
    const history=Array.from({length:30},(_,i)=>({date:new Date(first+i*86400000).toISOString().slice(0,10),price:100+i,avg_cost:100+i*.5,roi:i*.2,
      invested:(i+1)*amount,value:(i+1)*amount*1.05,coins:(i+1)*amount/100}));
    job.resolve({history,current_price:150,pricing_currency:'USDT',pricing_symbol:job.body.symbol,roi:5,final_value:amount*31.5,total_invested:amount*30,average_cost:114.5,total_coins:amount*.3,total_days:30})};
  window.errors=[];window.addEventListener('error',event=>errors.push(event.message));
  await import('/src/style.css');document.body.style.margin='0';
  document.querySelector('#app').style.cssText='container:app-content / inline-size;min-height:100dvh';
  const Dca=(await import('/src/views/tools/DCA.vue')).default,Other={render:()=>h('p','Other page')};window.showDca=ref(true);
  const app=createApp({setup:()=>()=>h(KeepAlive,null,{default:()=>h(showDca.value?Dca:Other)})}).use(i18n);app.config.errorHandler=error=>errors.push(String(error));window.app=app;app.mount('#app');
  window.wait=async check=>{const end=performance.now()+6000;while(!check()){if(performance.now()>end)throw Error('DCA did not settle: '+check+' '+errors.join(';'));await new Promise(r=>setTimeout(r,20))}};
  window.settle=async()=>{await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
  window.change=async(selector,value,event='input')=>{const node=document.querySelector(selector);node.value=value;node.dispatchEvent(new Event(event,{bubbles:true}));await settle()};
  await wait(()=>document.querySelector(input.deferContract?'.dca-page':'.dca-configuration form'));await settle();
`

for (const [width,height] of [[1764,932],[390,900]]) test(`DCA keeps the form in place while defaults and market context load at ${width}px`, options, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    await page.viewport(width, height)
    const phases = await page.evaluate(`
      ${prepare}
      document.querySelector('#app').style.cssText+=';height:100dvh;overflow:auto';await settle();
      const geometry=()=>({formTop:document.querySelector('form')?.getBoundingClientRect().top??null,
        marketTop:document.querySelector('.dca-market-context')?.getBoundingClientRect().top??null,
        emptyTop:document.querySelector('.dca-empty')?.getBoundingClientRect().top??null,
        skeletons:document.querySelectorAll('.dca-overview .app-skeleton-row').length,
        scrollTop:document.querySelector('#app').scrollTop,amount:document.querySelector('#dca-amount')?.value,
        canSubmit:!document.querySelector('.dca-submit')?.disabled});
      const initial=geometry();releaseContract();await wait(()=>marketRequests.length>0);await settle();
      const waiting=geometry();showDca.value=false;await settle();showDca.value=true;await settle();
      const revisited=geometry();marketRequests.forEach(resolve=>resolve());
      await wait(()=>!document.querySelector('.dca-market-actions button').disabled);await settle();
      return {initial,waiting,revisited,loaded:geometry(),marketCalls:marketRequests.length,calls:calls.length,errors};
    `, { startDate:'2024-02-15', deferContract:true, deferMarket:true })
    assert.notEqual(phases.initial.formTop, null, JSON.stringify(phases))
    assert.equal(phases.initial.amount, '100')
    assert.equal(phases.initial.canSubmit, false)
    assert.equal(phases.waiting.canSubmit, true)
    for (const phase of [phases.initial, phases.waiting, phases.revisited]) {
      assert.equal(phase.skeletons, 0)
      assert.equal(phase.scrollTop, 0)
      for (const key of ['formTop', 'marketTop', 'emptyTop']) assert.ok(Math.abs(phase[key]-phases.loaded[key])<1, JSON.stringify(phases))
    }
    assert.equal(phases.loaded.scrollTop, 0)
    assert.equal(phases.marketCalls, 1)
    assert.equal(phases.calls, 0)
    assert.deepEqual(phases.errors, [])
  } finally { await page.evaluate('app?.unmount()').catch(() => {}); await page.close() }
})

test('DCA waits for explicit submission and keeps its report across navigation, editing and expansion', options, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    await page.viewport(1764, 932)
    const initial = await page.evaluate(`
      ${prepare}
      const market=document.querySelector('.dca-market-context').getBoundingClientRect(),workspace=document.querySelector('.dca-workspace').getBoundingClientRect();
      const now=new Date(),today=Date.UTC(now.getFullYear(),now.getMonth(),now.getDate());
      return {age:(today-Date.parse(document.querySelector('input[type=date]').value))/86400000,
        hint:document.body.textContent.includes('留空则模拟最近'),collapsed:!!document.querySelector('.dca-execution-settings details,.dca-execution-settings summary'),
        timeVisible:document.querySelector('#dca-investment-time').getBoundingClientRect().height>0,zoneVisible:document.querySelector('#dca-timezone').getBoundingClientRect().height>0,
        marketAbove:market.bottom<=workspace.top,marketFull:Math.abs(market.width-workspace.width)<2,
        oldSwitch:document.querySelectorAll('.app-workspace-header button').length,formVisible:document.querySelector('form').getBoundingClientRect().width>0,
        calls:calls.length,pending:pending.length,metrics:document.querySelectorAll('.dca-output-values dd').length,canSubmit:!document.querySelector('.dca-submit').disabled};
    `, { startDate: '' })
    assert.deepEqual(initial, { age: 365, hint: false, collapsed: false, timeVisible: true, zoneVisible: true, marketAbove: true, marketFull: true, oldSwitch: 0, formVisible: true,
      calls:0, pending:0, metrics:0, canSubmit:true })
    assert.equal(await page.evaluate(`return document.querySelector('h1').textContent`), '定投模拟')

    const revisitedBeforeRun = await page.evaluate(`
      showDca.value=false;await settle();showDca.value=true;await settle();
      return {calls:calls.length,pending:pending.length,metrics:document.querySelectorAll('.dca-output-values dd').length,
        canSubmit:!document.querySelector('.dca-submit').disabled};
    `)
    assert.deepEqual(revisitedBeforeRun, { calls:0, pending:0, metrics:0, canSubmit:true })

    const edited = await page.evaluate(`
      document.querySelector('form').requestSubmit();await wait(()=>pending.length===1);complete();await wait(()=>document.querySelectorAll('.dca-results canvas').length===3);await settle();
      window.canvases=[...document.querySelectorAll('.dca-results canvas')];
      const {Chart}=await import('/src/utils/chartJsRuntime.ts');window.chartInstances=canvases.map(canvas=>Chart.getChart(canvas));
      await wait(()=>chartInstances.every(Boolean));
      window.context=document.querySelector('.dca-result-context').textContent;
      await change('#dca-amount','200');await change('#dca-strategy','ema_deviation','change');await change('#dca-investment-time','14:00','change');
      return {calls:calls.length,metrics:document.querySelectorAll('.dca-output-values dd').length,
        same:canvases.every((canvas,i)=>canvas===document.querySelectorAll('.dca-results canvas')[i]&&Chart.getChart(canvas)===chartInstances[i]),
        sameContext:context===document.querySelector('.dca-result-context').textContent,market:document.querySelector('.dca-context-values dd').textContent,
        beforeWidth:document.querySelector('.dca-results').getBoundingClientRect().width,
        plotHeight:canvases[0].getBoundingClientRect().height,chartTop:document.querySelector('.dca-roi-panel').getBoundingClientRect().top,
        chartBottom:document.querySelector('.dca-roi-panel').getBoundingClientRect().bottom,
        formBottom:document.querySelector('form').getBoundingClientRect().bottom,marketHeight:document.querySelector('.dca-market-context').getBoundingClientRect().height};
    `)
    assert.equal(edited.calls, 1)
    assert.equal(edited.metrics, 6)
    assert.equal(edited.same, true)
    assert.equal(edited.sameContext, true)
    assert.match(edited.market, /123/)
    assert.ok(edited.plotHeight > 550, `Wide ROI plot height: ${edited.plotHeight}`)
    assert.ok(edited.chartTop < 240 && edited.chartBottom <= 924, `Wide ROI bounds: ${edited.chartTop}–${edited.chartBottom}`)
    assert.ok(edited.formBottom < 780 && edited.marketHeight < 80)

    const revisitedWithReport = await page.evaluate(`
      showDca.value=false;await settle();showDca.value=true;await settle();
      const {Chart}=await import('/src/utils/chartJsRuntime.ts');
      return {calls:calls.length,pending:pending.length,metrics:document.querySelectorAll('.dca-output-values dd').length,
        same:canvases.every((canvas,i)=>canvas===document.querySelectorAll('.dca-results canvas')[i]&&Chart.getChart(canvas)===chartInstances[i]),
        sameContext:context===document.querySelector('.dca-result-context').textContent,amount:document.querySelector('#dca-amount').value};
    `)
    assert.deepEqual(revisitedWithReport, { calls:1, pending:0, metrics:6, same:true, sameContext:true, amount:'200' })

    const expanded = await page.evaluate(`
      document.querySelector('.dca-expand-results').click();await settle();
      const button=document.querySelector('.dca-expand-results').getBoundingClientRect(),chart=document.querySelector('.dca-roi-panel canvas').getBoundingClientRect(),panel=document.querySelector('.dca-roi-panel').getBoundingClientRect();
      const {Chart}=await import('/src/utils/chartJsRuntime.ts');
      const expanded={width:document.querySelector('.dca-results').getBoundingClientRect().width,hidden:getComputedStyle(document.querySelector('.dca-configuration')).display==='none',
        same:canvases.every((canvas,i)=>Chart.getChart(canvas)===chartInstances[i]),bottom:button.top>=chart.bottom,right:panel.right-button.right<30,calls:calls.length};
      document.querySelector('.dca-expand-results').click();await settle();return {...expanded,restored:document.querySelector('form').getBoundingClientRect().width>0,amount:document.querySelector('#dca-amount').value};
    `)
    assert.ok(expanded.width > edited.beforeWidth + 250)
    assert.deepEqual({ ...expanded, width: undefined }, { width: undefined, hidden: true, same: true, bottom: true, right: true, calls: 1, restored: true, amount: '200' })

    const recalculated = await page.evaluate(`
      document.querySelector('form').requestSubmit();await wait(()=>pending.length===1);await settle();
      const retained=document.querySelectorAll('.dca-results canvas').length===3&&document.querySelectorAll('.dca-output-values dd').length===6&&canvases.every((canvas,i)=>canvas===document.querySelectorAll('.dca-results canvas')[i]);
      await change('#dca-amount','300');await change('#dca-strategy','rsi_dynamic','change');const aborted=pending[0].signal.aborted;complete();
      await wait(()=>document.querySelectorAll('.dca-output-values dd').length===6);await settle();
      return {retained,aborted,calls:calls.map(body=>({amount:body.amount,strategy:body.strategy,time:body.investment_time})),draft:document.querySelector('#dca-amount').value,
        context:document.querySelector('.dca-result-context').textContent,errors};
    `)
    assert.equal(recalculated.retained, true)
    assert.equal(recalculated.aborted, false)
    assert.deepEqual(recalculated.calls, [{ amount: 100, strategy: 'standard', time: '00:00' }, { amount: 200, strategy: 'ema_deviation', time: '14:00' }])
    assert.equal(recalculated.draft, '300')
    assert.match(recalculated.context, /200/)
    assert.deepEqual(recalculated.errors, [])
    if (process.env.OPENTRADING_DCA_SCREENSHOT) await writeFile(process.env.OPENTRADING_DCA_SCREENSHOT, await page.screenshot())
    await page.viewport(1280, 780)
    const shortWindow = await page.evaluate(`
      await settle();await wait(()=>Math.abs(document.querySelector('.dca-roi-plot canvas').getBoundingClientRect().height-document.querySelector('.dca-roi-plot').getBoundingClientRect().height)<2);
      const panel=document.querySelector('.dca-roi-panel').getBoundingClientRect();
      return {top:panel.top,bottom:panel.bottom,plot:document.querySelector('.dca-roi-plot canvas').getBoundingClientRect().height,
        fits:document.documentElement.scrollWidth<=innerWidth,calls:calls.length};
    `)
    assert.ok(shortWindow.plot > 380, `Short-window ROI plot height: ${shortWindow.plot}`)
    assert.ok(shortWindow.top < 280 && shortWindow.bottom <= 772, `Short-window ROI bounds: ${shortWindow.top}–${shortWindow.bottom}`)
    assert.equal(shortWindow.fits, true)
    assert.equal(shortWindow.calls, 2)
    await page.viewport(390, 900)
    const mobile = await page.evaluate(`
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='en';theme.value='light';await settle();
      await Promise.all(document.getAnimations().filter(a=>a instanceof CSSTransition).map(a=>a.finished.catch(()=>{})));await settle();
      document.querySelector('.dca-results').scrollIntoView({block:'start'});await settle();
      return {fits:document.documentElement.scrollWidth<=innerWidth,time:document.querySelector('#dca-investment-time').getBoundingClientRect().height>0,
        zone:document.querySelector('#dca-timezone').getBoundingClientRect().height>0,title:document.querySelector('h1').textContent,
        plot:document.querySelector('.dca-roi-plot canvas').getBoundingClientRect().height,calls:calls.length,errors};
    `)
    assert.equal(mobile.fits, true)
    assert.equal(mobile.time, true)
    assert.equal(mobile.zone, true)
    assert.equal(mobile.title, 'DCA Simulator')
    assert.ok(mobile.plot > 300, `Mobile ROI plot height: ${mobile.plot}`)
    assert.equal(mobile.calls, 2)
    assert.deepEqual(mobile.errors, [])
    if (process.env.OPENTRADING_DCA_SCREENSHOT) await writeFile(process.env.OPENTRADING_DCA_SCREENSHOT.replace(/desktop\.png$/, 'mobile.png'), await page.screenshot())
  } finally { await page.evaluate('app?.unmount()').catch(() => {}); await page.close() }
})

test('DCA restores an explicitly saved start date while ignoring the old full-width layout preference', options, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    const restored = await page.evaluate(`${prepare}return {date:document.querySelector('input[type=date]').value,visible:document.querySelector('form').getBoundingClientRect().width>0,buttons:document.querySelectorAll('.app-workspace-header button').length}`, { startDate: '2024-02-15' })
    assert.deepEqual(restored, { date: '2024-02-15', visible: true, buttons: 0 })
  } finally { await page.evaluate('app?.unmount()').catch(() => {}); await page.close() }
})
