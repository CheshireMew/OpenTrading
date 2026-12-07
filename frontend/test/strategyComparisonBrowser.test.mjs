import assert from 'node:assert/strict'
import test from 'node:test'
import {browserSession} from './helpers/browserSession.mjs'

const options = {timeout:90_000, skip:!process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1'}
const names={donchian:'唐奇安趋势跟随',momentum:'时间序列动量组合',neutral:'中性区时间序列动量',aroon_v2:'Aroon 趋势策略',supertrend:'超级趋势策略',buy_hold:'买入持有'}
const historyNames=Object.values(names)
function draft(){return {status:'not_started',symbol:'binance:spot:BTCUSDT',timeframe:'4h',initial_equity:100000,
  commission_pct:.045,recipe_version:'btc-4h-full-equity-v2',started_at:null,updated_at:null,stopped_at:null,
  price:null,last_error:null,can_start:true,can_stop:false,accounts:Object.keys(names).map(id=>({id,name:names[id],
    equity:100000,return_pct:0,max_drawdown_pct:0,fees:0,realized_pnl:0,closed_trades:0,quantity:0,
    position:'flat',entry_price:null,stop:null,pending:null,timeframe:'4h'}))}}

async function layout(page){
  return page.evaluate(`return Object.fromEntries(['.app-title','#comparison-tab-live','#comparison-tab-history',
    '.strategy-actions .app-icon-button','.strategy-context','.strategy-chart-panel'].map(selector=>{
      const {x,y,width}=document.querySelector(selector).getBoundingClientRect();return [selector,{x,y,width}];
    }))`)
}
function assertStableLayout(actual,expected,label){
  for(const selector of Object.keys(expected))for(const key of ['x','y','width']){
    assert.ok(Math.abs(actual[selector][key]-expected[selector][key])<.5,
      `${label}: ${selector} ${key} shifted from ${expected[selector][key]} to ${actual[selector][key]}`)
  }
}

test('comparison tracks six aligned live curves with the neutral sleeve in live and historical views',options,async()=>{
  const browser=await browserSession(),context=await browser.context(),page=await browser.page(context)
  let status=draft(),writes=[],historyRequests=[]
  let releaseHistory
  const historyReady=new Promise(resolve=>{releaseHistory=resolve})
  const started=Date.now()-3600000
  browser.respond('/api/v1/strategy-comparison',()=>status)
  browser.respond('/api/v1/strategy-comparison/curve',()=>({points:status.status==='not_started'?[]:[
    {time:started,donchian:0,momentum:0,aroon_v2:0,supertrend:0,neutral:0,buy_hold:0},
    {time:started+1800000,donchian:1,momentum:2,aroon_v2:.6,supertrend:.8,neutral:-.3,buy_hold:-.5},
    {time:started+3600000,donchian:2.5,momentum:4,aroon_v2:1.5,supertrend:2,neutral:-.7,buy_hold:-1},
  ]}))
  browser.respond('/api/v1/strategy-comparison/fills',{items:[],next_offset:null})
  browser.respond('/api/v1/strategy-comparison/history',async req=>{
    historyRequests.push(req.url)
    await historyReady
    return {symbol:status.symbol,timeframe:'4h',initial_equity:100000,commission_pct:.045,
      recipe_version:status.recipe_version,start:started-86400000,end:started+3600000,bars:20363,data_hash:'test',
      accounts:draft().accounts.map((a,n)=>({...a,return_pct:[2.5,4,-.7,1.5,2,-1][n],annualized_return_pct:n+10})),
      points:[{time:started,donchian:0,momentum:0,neutral:0,aroon_v2:0,supertrend:0,buy_hold:0},
        {time:started+3600000,donchian:2.5,momentum:4,neutral:-.7,aroon_v2:1.5,supertrend:2,buy_hold:-1}],fills:[]}
  })
  browser.respond('/api/v1/strategy-comparison/start',req=>{
    writes.push(req.method)
    status={...draft(),status:'running',can_start:false,can_stop:true,price:100000,started_at:started,updated_at:Date.now()}
    status.accounts.forEach((a,n)=>{a.return_pct=[2.5,4,-.7,1.5,2,-1][n];a.equity=100000*(1+a.return_pct/100)})
    return status
  })
  browser.respond('/api/v1/strategy-comparison/stop',req=>{
    writes.push(req.method);status={...status,status:'stopped',can_stop:false,stopped_at:Date.now(),updated_at:Date.now()};return status
  })
  try{
    await page.viewport(1280,900)
    await page.evaluate(`
      const {createApp,createPinia}=await import('/test/helpers/vuePage.ts');
      await import('/src/style.css');await import('/src/styles/workspace-layouts.css');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      window.comparisonApp=createApp((await import('/src/views/tools/StrategyComparison.vue')).default).use(createPinia()).use(i18n);
      comparisonApp.mount('#app');
      for(let n=0;n<120&&!document.querySelector('.strategy-table tbody tr');n++)await new Promise(r=>setTimeout(r,50));
    `)
    const initial=await page.evaluate(`return {text:document.body.innerText,rows:document.querySelectorAll('.strategy-table-panel tbody tr').length,canvas:!!document.querySelector('.returns-chart canvas')}`)
    assert.equal(initial.rows,6);assert.ok(initial.text.includes('尚未启动'));assert.ok(initial.text.includes('中性区时间序列动量'));assert.ok(!initial.text.includes('EMA20'));assert.equal(writes.length,0);assert.ok(initial.canvas)
    const initialLayout=await layout(page)
    await page.evaluate(`document.querySelector('#comparison-tab-history').click();await (await import('/test/helpers/vuePage.ts')).nextTick();`)
    assertStableLayout(await layout(page),initialLayout,'history loading')
    releaseHistory()
    await page.evaluate(`for(let n=0;n<100&&!document.body.innerText.includes('年化收益率');n++)await new Promise(r=>setTimeout(r,50));`)
    assertStableLayout(await layout(page),initialLayout,'history loaded')
    const historical=await page.evaluate(`
      const {echarts}=await import('/test/helpers/vuePage.ts');const option=echarts.getInstanceByDom(document.querySelector('.returns-chart')).getOption();
      return {names:option.series.map(s=>s.name),last:option.series.map(s=>s.data.at(-1)),
        startButton:Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='开始跟踪'),
        selected:document.querySelector('#comparison-tab-history').getAttribute('aria-selected')};
    `)
    assert.deepEqual(historical.names,historyNames);assert.deepEqual(historical.last,[2.5,4,-.7,1.5,2,-1])
    assert.equal(historical.startButton,false);assert.equal(historical.selected,'true');assert.equal(writes.length,0)
    await page.evaluate(`const {nextTick}=await import('/test/helpers/vuePage.ts');Array.from(document.querySelectorAll('.strategy-ranges button')).find(b=>b.textContent==='7天').click();await nextTick();for(let n=0;n<100&&document.querySelector('[role=tabpanel]').getAttribute('aria-busy')==='true';n++)await new Promise(r=>setTimeout(r,50));`)
    const query=new URL(historyRequests.at(-1),'http://test').searchParams
    assert.equal(Number(query.get('since')),started+3600000-7*86400000)
    assert.equal(writes.length,0)
    await page.evaluate(`document.querySelector('#comparison-tab-live').click();for(let n=0;n<100&&!document.querySelector('.strategy-status')?.textContent.includes('尚未启动');n++)await new Promise(r=>setTimeout(r,50));`)
    assertStableLayout(await layout(page),initialLayout,'live restored')
    await page.evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='开始跟踪').click();for(let n=0;n<100&&!document.body.innerText.includes('+2.50%');n++)await new Promise(r=>setTimeout(r,50));`)
    assert.deepEqual(writes,['POST'])
    const chart=await page.evaluate(`
      const {echarts}=await import('/test/helpers/vuePage.ts');const instance=echarts.getInstanceByDom(document.querySelector('.returns-chart'));
      const option=instance.getOption();return {names:option.series.map(s=>s.name),values:option.series.map(s=>s.data),length:option.xAxis[0].data.length,text:document.body.innerText,
        connectsMissing:option.series.some(s=>s.connectNulls),missingTooltip:['-',null,undefined,NaN].map(v=>option.tooltip[0].valueFormatter(v)),numericTooltip:option.tooltip[0].valueFormatter(-.25)};
    `)
    assert.deepEqual(chart.names,Object.values(names));assert.equal(chart.length,3)
    assert.deepEqual(chart.values,[[0,1,2.5],[0,2,4],[0,-.3,-.7],[0,.6,1.5],[0,.8,2],[0,-.5,-1]])
    assert.equal(chart.connectsMissing,false);assert.deepEqual(chart.missingTooltip,['—','—','—','—']);assert.equal(chart.numericTooltip,'-0.25%')
    assert.ok(chart.text.includes('跟踪中'))
    assertStableLayout(await layout(page),initialLayout,'live running')
    await page.viewport(390,844)
    const mobile=await page.evaluate(`await new Promise(r=>setTimeout(r,150));return {width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,chart:document.querySelector('.returns-chart').getBoundingClientRect().width}`)
    assert.ok(mobile.scroll<=mobile.width+2,JSON.stringify(mobile));assert.ok(mobile.chart<=mobile.width)
    const mobileLayout=await layout(page)
    await page.evaluate(`document.querySelector('#comparison-tab-history').click();for(let n=0;n<100&&!document.body.innerText.includes('年化收益率');n++)await new Promise(r=>setTimeout(r,50));`)
    assertStableLayout(await layout(page),mobileLayout,'mobile history')
    await page.evaluate(`document.querySelector('#comparison-tab-live').click();for(let n=0;n<100&&!document.querySelector('.strategy-status')?.textContent.includes('跟踪中');n++)await new Promise(r=>setTimeout(r,50));`)
    assertStableLayout(await layout(page),mobileLayout,'mobile live restored')
    await page.evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='结束跟踪').click();`)
    assert.deepEqual(writes,['POST'])
    await page.evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='结束跟踪').click();for(let n=0;n<100&&!document.querySelector('.strategy-status').textContent.includes('已结束');n++)await new Promise(r=>setTimeout(r,50));`)
    assert.deepEqual(writes,['POST','POST'])
    status={...draft(),can_start:false}
    await page.evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.getAttribute('aria-label')==='刷新').click();for(let n=0;n<100&&!document.body.innerText.includes('尚未启动');n++)await new Promise(r=>setTimeout(r,50));`)
    assert.equal(await page.evaluate(`return Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='开始跟踪')`),false)
  }finally{releaseHistory();await page.evaluate(`window.comparisonApp?.unmount()`).catch(()=>{});await page.close();await browser.close()}
})
