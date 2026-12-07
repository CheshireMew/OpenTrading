import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout: 60_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }
async function pageAt() { session ??= await browserSession({ publicSite: false }); return session.page(await session.context()) }

test('workspace trading, replay and bottom panel choices survive a full reload without resetting on symbol changes', options, async () => {
  const page = await pageAt()
  const documents = `
    const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
    const {createBrowserDocuments}=await import('/src/modules/chartWorkspace/browserDocuments.ts');
    const local=createBrowserDocuments({list:async()=>[],version:async()=>{throw Error('Unexpected legacy revision')}});chartApi.documents=local.list;chartApi.save=local.save;chartApi.document=local.get;
  `
  const inspect = `
    return {amount:setup.chart.paper.amount.value,replayAmount:setup.chart.replay.amount.value,speed:setup.chart.replay.speed.value,
      synchronized:setup.chart.replay.synchronized.value,stepInterval:setup.chart.replay.stepInterval.value,capital:setup.chart.replay.account.initialBalance,
      comparison:setup.chart.comparisons.addMode.value,bottom:setup.bottomTab,grouping:setup.bookGrouping,quote:setup.bookQuote,
      trading:setup.tradingOpen,book:setup.bookOpen,kind:document.querySelector('.cw-ticket-kind')?.value,errors};
  `
  try {
    await page.viewport(1440,900);await page.evaluate(documents);assert.deepEqual(await mountWorkspace(page,{persistDocuments:true}),[])
    await page.evaluate(`
      setup.chart.paper.amount.value=2750;setup.chart.replay.amount.value=450;setup.chart.replay.setSpeed(60);
      setup.chart.replay.synchronized.value=true;setup.chart.replay.stepInterval.value='4h';setup.chart.replay.setInitialBalance(50000);
      setup.chart.comparisons.addMode.value='price';setup.tradingOpen=true;setup.bookOpen=false;setup.bookGrouping=50;setup.bookQuote=true;
      setup.bottomTab='paper';await settle();
      const kind=document.querySelector('.cw-ticket-kind');kind.value='limit';kind.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      await setup.chart.selectSymbol(catalog[1].id);await settle();await waitFor(()=>setup.saveStatus==='saved');
    `)
    const expected={amount:2750,replayAmount:450,speed:60,synchronized:true,stepInterval:'4h',capital:50000,comparison:'price',bottom:'paper',grouping:50,quote:true,trading:true,book:false,kind:'limit',errors:[]}
    assert.deepEqual(await page.evaluate(inspect),expected)
    await page.navigate(session.origin+'/__tests__/blank')
    await page.evaluate(documents);assert.deepEqual(await mountWorkspace(page,{persistDocuments:true}),[])
    assert.deepEqual(await page.evaluate(inspect),expected)
  } finally { await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close() }
})

test('strategy tester restores overrides and keeps each script input set when metadata reloads', options, async () => {
  const page = await pageAt()
  const mount = `
    const {createApp,h,nextTick,ref}=await import('/test/helpers/vuePage.ts');
    window.nextTick=nextTick;
    const i18n=(await import('/src/i18n/index.ts')).default;
    const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');chartApi.runPage=async()=>({items:[],total:0,offset:0,limit:20});
    const Tester=(await import('/src/components/chartWorkspace/StrategyTester.vue')).default;
    const script=id=>({id,version:1,name:id,data:{source:['//@version=6','strategy("'+id+'")','length=input.int(14,"Length",minval=1)','enabled=input.bool(true,"Enabled")','plot(ta.sma(close,length))'].join(String.fromCharCode(10))}});
    window.scripts=[script('a'),script('b')];window.selected=ref(scripts[0]);window.testErrors=[];
    document.querySelector('#app').style.cssText='width:1200px;height:700px';
    window.testerApp=createApp({render:()=>h(Tester,{script:selected.value,scripts,symbol:{id:'binance:spot:BTCUSDT',name:'BTC/USDT',currency:'USDT',timeframes:['1h'],metadata:{}},timeframe:'1h',dark:true})}).use(i18n);
    testerApp.config.errorHandler=error=>testErrors.push(String(error));testerApp.mount('#app');
    window.wait=async check=>{const deadline=performance.now()+8000;while(!check()){if(performance.now()>deadline)throw Error('Tester did not settle '+check+' '+JSON.stringify(testErrors));await new Promise(resolve=>setTimeout(resolve,20))}};
    window.state=()=>document.querySelector('.tester').__vueParentComponent.setupState;
    await wait(()=>state().inputFields.length===2);
  `
  const inspect=`return {capital:String(state().capital),quantity:String(state().quantity),qtyType:state().qtyType,currency:state().accountCurrency,
    commission:String(state().commission),slippage:String(state().slippage),start:state().start,end:state().end,recordKind:state().recordKind,showInputs:state().showInputs,inputs:{...state().inputs},errors:testErrors}`
  try {
    await page.evaluate(mount)
    await page.evaluate(`
      Object.assign(state(),{capital:25000,quantity:15,qtyType:'percent_of_equity',accountCurrency:'USD',commission:0,slippage:2,start:'2025-01-01T00:00',end:'2026-01-01T00:00',recordKind:'analysis',showInputs:true});
      state().inputs.Length=34;state().inputs.Enabled=false;
      selected.value=scripts[1];await nextTick();await wait(()=>state().declaration==='strategy'&&state().inputFields.length===2);
      state().inputs.Length=55;
      selected.value=scripts[0];await nextTick();await wait(()=>state().inputs.Length===34);
    `)
    const expected={capital:'25000',quantity:'15',qtyType:'percent_of_equity',currency:'USD',commission:'0',slippage:'2',start:'2025-01-01T00:00',end:'2026-01-01T00:00',recordKind:'analysis',showInputs:true,inputs:{Length:34,Enabled:false},errors:[]}
    assert.deepEqual(await page.evaluate(inspect),expected)
    await page.navigate(session.origin+'/__tests__/blank');await page.evaluate(mount)
    assert.deepEqual(await page.evaluate(inspect),expected)
  } finally { await page.evaluate('window.testerApp?.unmount()').catch(()=>{});await page.close() }
})

test('market chart settings and indicator parameters restore when the chart is recreated', options, async () => {
  const page = await pageAt()
  const mount=`
    const {createApp,nextTick}=await import('/test/helpers/vuePage.ts');
    const i18n=(await import('/src/i18n/index.ts')).default;
    const MarketChart=(await import('/src/components/MarketChart.vue')).default;
    const end=Math.floor(Date.now()/3600000)*3600000;
    const data=Array.from({length:100},(_,i)=>({time:end-(100-i)*3600000,open:100+i,high:103+i,low:99+i,close:102+i,volume:10}));
    document.querySelector('#app').style.cssText='width:900px;height:600px';
    window.marketErrors=[];window.marketApp=createApp(MarketChart,{symbol:'TEST',timeframe:'1h',data});
    marketApp.use(i18n);marketApp.config.errorHandler=error=>marketErrors.push(String(error));window.market=marketApp.mount('#app');
    window.wait=async check=>{const deadline=performance.now()+8000;while(!check()){if(performance.now()>deadline)throw Error('Market chart did not settle '+JSON.stringify(marketErrors));await new Promise(resolve=>setTimeout(resolve,20))}};
    await wait(()=>market.isReady());
  `
  const inspect=`const current=market.workspace.active.chart;return {style:current.renderer.get('priceStyle'),grid:current.renderer.getConfig().grid.vertLines.visible,
    titles:current.renderer.getConfig().legend?.showTitles,indicators:current.indicators().filter(item=>item.nativeType==='ema').map(item=>item.inputValues()),errors:marketErrors}`
  try {
    await page.evaluate(mount)
    await page.evaluate(`const w=market.workspace,c=w.active.chart;w.active.setPriceStyle('line');c.renderer.applyConfig({grid:{vertLines:{visible:false}}});
      w.context().addNativeIndicator('ema');c.indicators().find(item=>item.nativeType==='ema').setInputs({length:34});w.context().stateChanged();`)
    const expected=await page.evaluate(inspect)
    assert.equal(expected.style,'line');assert.equal(expected.grid,false);assert.equal(expected.indicators[0].length,34);assert.deepEqual(expected.errors,[])
    await page.navigate(session.origin+'/__tests__/blank');await page.evaluate(mount)
    assert.deepEqual(await page.evaluate(inspect),expected)
  } finally { await page.evaluate('window.marketApp?.unmount()').catch(()=>{});await page.close() }
})

test('indicator chart range choices restore and reset independently', options, async () => {
  const page = await pageAt()
  const mount=`
    const {createApp,h,ref,nextTick}=await import('/test/helpers/vuePage.ts');
    window.nextTick=nextTick;
    const i18n=(await import('/src/i18n/index.ts')).default;
    const Chart=(await import('/src/components/IndicatorChart.vue')).default;
    const history=Array.from({length:400},(_,i)=>({date:new Date(Date.UTC(2025,0,1)+i*86400000).toISOString(),value:i+1}));
    window.indicator=ref({indicator_id:'TEST_A',name:'Test',history});
    window.chartApp=createApp({render:()=>h(Chart,{indicator:indicator.value})}).use(i18n);chartApp.mount('#app');
    window.wait=async check=>{const deadline=performance.now()+8000;while(!check()){if(performance.now()>deadline)throw Error('Chart range did not settle');await new Promise(resolve=>setTimeout(resolve,20))}};
    window.select=()=>document.querySelector('.chart-navigation select');await wait(()=>select()&&!select().disabled);
    window.choose=value=>{select().value=value;select().dispatchEvent(new Event('change',{bubbles:true}))};
  `
  try {
    await page.evaluate(mount);await page.evaluate(`choose('90');await nextTick()`)
    assert.equal(await page.evaluate('return select().value'),'90')
    await page.evaluate('chartApp.unmount()');await page.navigate(session.origin+'/__tests__/blank');await page.evaluate(mount)
    assert.equal(await page.evaluate('return select().value'),'90')
    await page.evaluate(`indicator.value={...indicator.value,indicator_id:'TEST_B'};await nextTick();await wait(()=>select().value==='all')`)
    await page.evaluate(`indicator.value={...indicator.value,indicator_id:'TEST_A'};await nextTick();await wait(()=>select().value==='90');choose('all');chartApp.unmount()`)
    await page.navigate(session.origin+'/__tests__/blank');await page.evaluate(mount)
    assert.equal(await page.evaluate('return select().value'),'all')
  } finally { await page.evaluate('window.chartApp?.unmount()').catch(()=>{});await page.close() }
})
