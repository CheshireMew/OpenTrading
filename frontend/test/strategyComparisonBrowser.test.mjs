import assert from 'node:assert/strict'
import test from 'node:test'
import {browserSession} from './helpers/browserSession.mjs'

const options = {timeout:90_000, skip:!process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1'}
const names={donchian:'唐奇安趋势跟随',momentum:'时间序列动量组合',neutral:'中性区时间序列动量',aroon_v2:'Aroon 趋势策略',supertrend:'超级趋势策略',buy_hold:'买入持有'}
const historyNames=[names.buy_hold,...Object.values(names).slice(0,-1)]
function draft(){return {status:'not_started',symbol:'binance:spot:BTCUSDT',timeframe:'4h',initial_equity:100000,
  commission_pct:.045,recipe_version:'btc-4h-full-equity-v2',started_at:null,updated_at:null,stopped_at:null,
  price:null,last_error:null,can_start:true,can_stop:false,accounts:Object.keys(names).map(id=>({id,name:names[id],
    equity:100000,return_pct:0,max_drawdown_pct:0,fees:0,realized_pnl:0,closed_trades:0,quantity:0,
    position:'flat',entry_price:null,stop:null,pending:null,timeframe:'4h'}))}}

async function layout(page){
  return page.evaluate(`return Object.fromEntries(['.app-title','#comparison-tab-live','#comparison-tab-history',
    '.strategy-actions .app-icon-button','.strategy-context','.strategy-dashboard'].map(selector=>{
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
  let status=draft(),writes=[],historyRequests=[],statusReads=0,curveRequests=[]
  let releaseHistory
  const historyReady=new Promise(resolve=>{releaseHistory=resolve})
  const started=Date.now()-3600000
  browser.respond('/api/v1/strategy-comparison',()=>{statusReads++;return status})
  browser.respond('/api/v1/strategy-comparison/curve',request=>{curveRequests.push(request.url);return ({points:status.status==='not_started'?[]:[
    {time:started,donchian:0,momentum:0,aroon_v2:0,supertrend:0,neutral:0,buy_hold:0},
    {time:started+1800000,donchian:1,momentum:2,aroon_v2:.6,supertrend:.8,neutral:-.3,buy_hold:-.5},
    {time:started+3600000,donchian:2.5,momentum:4,aroon_v2:1.5,supertrend:2,neutral:-.7,buy_hold:-1},
  ]})})
  const entry=(sequence,sleeve,time,side='buy',kind='entry')=>({sequence,sleeve,time,side,kind,
    price:99000,quantity:2,fee:89.1,reason:kind==='entry'?'entry':'signal',realized_pnl:kind==='entry'?null:100,equity:100000})
  const executions=[entry(2,'momentum',started+600000),entry(5,'neutral',started+1800000,'sell'),
    entry(4,'momentum',started+1500000,'sell','exit'),entry(1,'buy_hold',started),entry(3,'donchian',started+1200000),
    {...entry(6,'neutral',started+1500000,'buy','exit'),realized_pnl:-250},
    {...entry(7,'donchian',started+1600000,'sell','exit'),realized_pnl:0},
    entry(8,'buy_hold',started+1800000,'sell','exit')]
  browser.respond('/api/v1/strategy-comparison/fills',()=>({items:status.status==='not_started'?[]:executions,next_offset:null}))
  browser.respond('/api/v1/strategy-comparison/history',async req=>{
    historyRequests.push(req.url)
    await historyReady
    const since=new URL(req.url,'http://test').searchParams.get('since')
    if (since && historyRequests.length===2) throw new Error('Delayed history unavailable')
    return {symbol:status.symbol,timeframe:'4h',initial_equity:100000,commission_pct:.045,
      recipe_version:status.recipe_version,start:started-30*86400000,end:started+3600000,bars:20363,data_hash:'test',
      accounts:draft().accounts.map((a,n)=>({...a,return_pct:[2.5,4,-.7,1.5,2,-1][n],annualized_return_pct:n+10})),
      points:[{time:since ? Number(since) : started-30*86400000,donchian:0,momentum:0,neutral:0,aroon_v2:0,supertrend:0,buy_hold:0},
        {time:started+3600000,donchian:2.5,momentum:4,neutral:-.7,aroon_v2:1.5,supertrend:2,buy_hold:-1}],fills:[]}
  })
  browser.respond('/api/v1/strategy-comparison/start',req=>{
    writes.push(req.method)
    status={...draft(),status:'running',can_start:false,can_stop:true,price:100000,started_at:started,updated_at:Date.now()}
    status.accounts.forEach((a,n)=>{a.return_pct=[2.5,4,-.7,1.5,2,-1][n];a.equity=100000*(1+a.return_pct/100)})
    Object.assign(status.accounts[0],{quantity:1,position:'long',entry_price:102000})
    Object.assign(status.accounts[1],{quantity:2,position:'long',entry_price:99000})
    Object.assign(status.accounts[2],{quantity:-3,position:'short',entry_price:101000,pending:'exit'})
    Object.assign(status.accounts[5],{quantity:1,position:'long',entry_price:100000})
    return status
  })
  browser.respond('/api/v1/strategy-comparison/stop',req=>{
    writes.push(req.method);status={...status,status:'stopped',can_stop:false,stopped_at:Date.now(),updated_at:Date.now(),
      accounts:status.accounts.map(a=>({...a,quantity:0,position:'flat',entry_price:null,pending:null}))};return status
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
    assert.ok(initial.text.includes('当前暂无策略持仓'));assert.ok(initial.text.includes('暂无策略平仓记录'))
    assert.ok(initial.text.includes('最近平仓'));assert.ok(!initial.text.includes('最近开仓'))
    const initialLayout=await layout(page)
    await page.evaluate(`document.querySelector('#comparison-tab-history').click();await (await import('/test/helpers/vuePage.ts')).nextTick();`)
    assertStableLayout(await layout(page),initialLayout,'history loading')
    releaseHistory()
    await page.evaluate(`for(let n=0;n<100&&!document.body.innerText.includes('年化收益率');n++)await new Promise(r=>setTimeout(r,50));`)
    assertStableLayout(await layout(page),initialLayout,'history loaded')
    const historical=await page.evaluate(`
      const {echarts}=await import('/test/helpers/vuePage.ts');const option=echarts.getInstanceByDom(document.querySelector('.returns-chart')).getOption();
      return {names:option.series.map(s=>s.name),last:option.series.map(s=>s.data.at(-1)[1]),
        startButton:Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='开始跟踪'),
        selected:document.querySelector('#comparison-tab-history').getAttribute('aria-selected')};
    `)
    assert.deepEqual(historical.names,historyNames);assert.deepEqual(historical.last,[-1,2.5,4,-.7,1.5,2])
    assert.equal(historical.startButton,false);assert.equal(historical.selected,'true');assert.equal(writes.length,0)
    assert.equal(await page.evaluate(`return !!document.querySelector('.comparison-sidebar')`),false)
    await page.evaluate(`const {nextTick}=await import('/test/helpers/vuePage.ts');Array.from(document.querySelectorAll('.strategy-ranges button')).find(b=>b.textContent==='7天').click();await nextTick();for(let n=0;n<100&&document.querySelector('[role=tabpanel]').getAttribute('aria-busy')==='true';n++)await new Promise(r=>setTimeout(r,50));`)
    const recovery=await page.evaluate(`
      const {echarts}=await import('/test/helpers/vuePage.ts')
      const read=()=>{
        const chart=echarts.getInstanceByDom(document.querySelector('.returns-chart'))
        return {pressed:document.querySelector('.strategy-ranges[aria-label] [aria-pressed=true]').innerText,
          period:document.querySelector('.strategy-chart-foot span').innerText,
          first:chart.getOption().series[0].data[0][0]}
      }
      const previous=read()
      document.querySelector('.app-request-error button').click()
      for(let n=0;n<100 && (document.querySelector('.app-request-error')||!echarts.getInstanceByDom(document.querySelector('.returns-chart'))?.getOption()?.series?.length||document.querySelector('[role=tabpanel]').getAttribute('aria-busy')==='true');n++)await new Promise(r=>setTimeout(r,40))
      return {previous,after:read(),error:!!document.querySelector('.app-request-error')}
    `)
    assert.equal(recovery.previous.pressed,'全部')
    assert.equal(recovery.previous.first,started-30*86400000)
    assert.equal(recovery.after.pressed,'7天')
    assert.equal(recovery.after.first,started+3600000-7*86400000)
    assert.notEqual(recovery.after.period,recovery.previous.period)
    assert.equal(recovery.error,false)
    assert.equal(historyRequests.length,3)
    const query=new URL(historyRequests.at(-1),'http://test').searchParams
    assert.equal(Number(query.get('since')),started+3600000-7*86400000)
    assert.equal(writes.length,0)
    await page.evaluate(`document.querySelector('#comparison-tab-live').click();for(let n=0;n<100&&!document.querySelector('.strategy-status')?.textContent.includes('尚未启动');n++)await new Promise(r=>setTimeout(r,50));`)
    assertStableLayout(await layout(page),initialLayout,'live restored')
    await page.evaluate(`
      const {echarts}=await import('/test/helpers/vuePage.ts');
      Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='开始跟踪').click();
      const ready=()=>document.body.innerText.includes('+2.50%') &&
        echarts.getInstanceByDom(document.querySelector('.returns-chart'))?.getOption()?.series?.[0]?.data?.length===3;
      for(let n=0;n<100&&!ready();n++)await new Promise(r=>setTimeout(r,50));
      if(!ready())throw Error('Live comparison curve did not render after starting tracking');
    `)
    assert.deepEqual(writes,['POST'])
    const chart=await page.evaluate(`
      const {echarts}=await import('/test/helpers/vuePage.ts');const instance=echarts.getInstanceByDom(document.querySelector('.returns-chart'));
      const option=instance.getOption();return {names:option.series.map(s=>s.name),values:option.series.map(s=>s.data.map(point=>point[1])),length:option.xAxis[0].data.length,text:document.body.innerText,
        connectsMissing:option.series.some(s=>s.connectNulls),
        popup:Array.from(option.tooltip[0].formatter([{axisValue:option.series[0].data[1][0]}]).querySelectorAll('strong'),el=>el.textContent)};
    `)
    assert.deepEqual(chart.names,historyNames);assert.equal(chart.length,3)
    assert.deepEqual(chart.values,[[0,-.5,-1],[0,1,2.5],[0,2,4],[0,-.3,-.7],[0,.6,1.5],[0,.8,2]])
    assert.equal(chart.connectsMissing,false);assert.deepEqual(chart.popup,['-0.5%','1%','2%','-0.3%','0.6%','0.8%'])
    assert.ok(chart.text.includes('跟踪中'))
    assertStableLayout(await layout(page),initialLayout,'live running')
    const sidebar=await page.evaluate(`
      for(let n=0;n<100&&document.querySelectorAll('.comparison-closed-trade').length!==3;n++)await new Promise(r=>setTimeout(r,50));
      const box=selector=>{const {x,y,width,height}=document.querySelector(selector).getBoundingClientRect();return {x,y,width,height}};
      const compact=el=>({rows:el.children.length,height:el.getBoundingClientRect().height,
        lineHeights:Array.from(el.children).map(row=>row.getBoundingClientRect().height)});
      return {chart:box('.strategy-chart-panel'),side:box('.comparison-sidebar'),panels:Array.from(document.querySelectorAll('.comparison-side-panel')).map(el=>el.getBoundingClientRect().height),
        positions:Array.from(document.querySelectorAll('.comparison-position')).map(el=>({id:el.dataset.strategy,text:el.innerText,pnl:el.querySelector('.comparison-position-pnl').innerText,
          percent:el.querySelector('.comparison-position-return').innerText,size:el.querySelector('.comparison-position-size').innerText,
          sign:el.querySelector('.comparison-position-pnl').className,...compact(el)})),
        closed:Array.from(document.querySelectorAll('.comparison-closed-trade')).map(el=>({sequence:Number(el.dataset.sequence),text:el.innerText,
          pnl:el.querySelector('.comparison-closed-pnl').innerText,sign:el.querySelector('.comparison-closed-pnl').className,
          time:el.querySelector('time').dateTime,...compact(el)})),text:document.querySelector('.comparison-sidebar').innerText};
    `)
    assert.ok(sidebar.side.x>=sidebar.chart.x+sidebar.chart.width+14,JSON.stringify(sidebar))
    assert.ok(Math.abs(sidebar.chart.height-sidebar.side.height)<1,JSON.stringify(sidebar))
    assert.ok(sidebar.panels.every(height=>height>140),JSON.stringify(sidebar))
    assert.deepEqual(sidebar.positions.map(p=>p.id),['donchian','momentum','neutral'])
    assert.ok(sidebar.positions[0].pnl.includes('-2,000.00'));assert.ok(sidebar.positions[0].sign.includes('is-negative'))
    assert.ok(sidebar.positions[1].pnl.includes('+2,000.00'));assert.ok(sidebar.positions[1].percent.includes('+1.01%'));assert.ok(sidebar.positions[1].sign.includes('is-positive'))
    assert.ok(sidebar.positions[2].pnl.includes('+3,000.00'));assert.ok(sidebar.positions[2].percent.includes('+0.99%'));assert.ok(sidebar.positions[2].text.includes('持空'));assert.ok(sidebar.positions[2].text.includes('待下一根开盘离场'))
    assert.deepEqual(sidebar.positions.map(p=>p.size),['100,000.00 USDT','200,000.00 USDT','300,000.00 USDT'])
    assert.ok(sidebar.positions[1].text.includes('开仓价 99,000.00'));assert.ok(!sidebar.text.includes('BTC'))
    assert.deepEqual(sidebar.closed.map(e=>e.sequence),[7,6,4]);assert.ok(sidebar.closed[0].text.includes('平多'));assert.ok(sidebar.closed[1].text.includes('平空'))
    assert.ok(sidebar.closed[0].pnl.includes('0.00 USDT'));assert.ok(!sidebar.closed[0].sign.includes('is-positive'));assert.ok(!sidebar.closed[0].sign.includes('is-negative'))
    assert.ok(sidebar.closed[1].pnl.includes('-250.00 USDT'));assert.ok(sidebar.closed[1].sign.includes('is-negative'))
    assert.ok(sidebar.closed[2].pnl.includes('+100.00 USDT'));assert.ok(sidebar.closed[2].sign.includes('is-positive'))
    assert.ok(sidebar.closed.every(e=>e.text.includes('198,000.00 USDT')&&!e.text.includes('开多')&&!e.text.includes('开空')))
    assert.equal(sidebar.closed[0].time,new Date(started+1600000).toISOString())
    for(const row of [...sidebar.positions,...sidebar.closed]){
      assert.equal(row.rows,2,JSON.stringify(row));assert.ok(row.height<65,JSON.stringify(row));assert.ok(row.lineHeights.every(h=>h<24),JSON.stringify(row))
    }
    status={...status,price:98000,updated_at:Date.now()+1}
    const refreshed=await page.evaluate(`
      for(let n=0;n<160&&!document.querySelector('[data-strategy="momentum"] .comparison-position-pnl')?.textContent.includes('-2,000.00');n++)await new Promise(r=>setTimeout(r,50));
      return Array.from(document.querySelectorAll('.comparison-position')).map(el=>({pnl:el.querySelector('.comparison-position-pnl').innerText,
        percent:el.querySelector('.comparison-position-return').innerText,size:el.querySelector('.comparison-position-size').innerText}));
    `)
    assert.ok(refreshed[1].pnl.includes('-2,000.00'));assert.ok(refreshed[1].percent.includes('-1.01%'));assert.ok(refreshed[2].pnl.includes('+9,000.00'))
    assert.equal(refreshed[1].size,'196,000.00 USDT');assert.equal(refreshed[2].size,'294,000.00 USDT');assert.deepEqual(writes,['POST'])
    await page.evaluate(`for(let n=0;n<100&&document.querySelector('.strategy-actions .app-icon-button').disabled;n++)await new Promise(r=>setTimeout(r,50));`)
    status={...status,refresh_interval_seconds:1800,updated_at:Date.now()-300000}
    await page.evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.getAttribute('aria-label')==='刷新').click();await (await import('/test/helpers/vuePage.ts')).nextTick();for(let n=0;n<100&&document.querySelector('[role=tabpanel]').getAttribute('aria-busy')==='true';n++)await new Promise(r=>setTimeout(r,50));`)
    const cachedReads=statusReads
    const periodic=await page.evaluate(`await new Promise(r=>setTimeout(r,5500));return {warning:document.body.innerText.includes('行情更新暂时中断'),text:document.querySelector('.comparison-sidebar').innerText}`)
    assert.equal(statusReads,cachedReads,'Server snapshots must not keep the original five-second polling')
    assert.equal(periodic.warning,false,'A half-hour snapshot must not be considered stale after two minutes')
    await page.evaluate(`const {echarts}=await import('/test/helpers/vuePage.ts');echarts.getInstanceByDom(document.querySelector('.returns-chart')).dispatchAction({type:'dataZoom',start:25,end:75});await new Promise(r=>setTimeout(r,800));`)
    const zoomQuery=new URL(curveRequests.at(-1),'http://test').searchParams
    assert.equal(Number(zoomQuery.get('since')),started+900000)
    assert.equal(Number(zoomQuery.get('until')),started+2700000)
    assert.ok(Number(zoomQuery.get('limit'))>=600 && Number(zoomQuery.get('limit'))<=2400)
    await page.viewport(960,900)
    const stacked=await page.evaluate(`await new Promise(r=>setTimeout(r,150));const chart=document.querySelector('.strategy-chart-panel').getBoundingClientRect(),side=document.querySelector('.comparison-sidebar').getBoundingClientRect();return {chartBottom:chart.bottom,sideTop:side.top,sideWidth:side.width,width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth}`)
    assert.ok(stacked.sideTop>=stacked.chartBottom+14,JSON.stringify(stacked));assert.ok(stacked.scroll<=stacked.width+2,JSON.stringify(stacked))
    await page.viewport(390,844)
    const mobile=await page.evaluate(`await new Promise(r=>setTimeout(r,150));const panels=Array.from(document.querySelectorAll('.comparison-side-panel')).map(el=>{const {x,y,width,height}=el.getBoundingClientRect();return {x,y,width,height}});return {width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,chart:document.querySelector('.returns-chart').getBoundingClientRect().width,panels,
      rows:Array.from(document.querySelectorAll('.comparison-position,.comparison-closed-trade')).map(el=>({height:el.getBoundingClientRect().height,
        heading:el.firstElementChild.getBoundingClientRect().height,details:el.lastElementChild.getBoundingClientRect().height}))}`)
    assert.ok(mobile.scroll<=mobile.width+2,JSON.stringify(mobile));assert.ok(mobile.chart<=mobile.width)
    assert.ok(mobile.panels[1].y>=mobile.panels[0].y+mobile.panels[0].height+12,JSON.stringify(mobile))
    assert.ok(mobile.rows.every(row=>row.height<65&&row.heading<24&&row.details<24),JSON.stringify(mobile))
    const mobileLayout=await layout(page)
    await page.evaluate(`document.querySelector('#comparison-tab-history').click();for(let n=0;n<100&&!document.body.innerText.includes('年化收益率');n++)await new Promise(r=>setTimeout(r,50));`)
    assertStableLayout(await layout(page),mobileLayout,'mobile history')
    await page.evaluate(`document.querySelector('#comparison-tab-live').click();for(let n=0;n<100&&!document.querySelector('.strategy-status')?.textContent.includes('跟踪中');n++)await new Promise(r=>setTimeout(r,50));`)
    assertStableLayout(await layout(page),mobileLayout,'mobile live restored')
    await page.evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='结束跟踪').click();`)
    assert.deepEqual(writes,['POST'])
    await page.evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='结束跟踪').click();for(let n=0;n<100&&!document.querySelector('.strategy-status').textContent.includes('已结束');n++)await new Promise(r=>setTimeout(r,50));`)
    assert.deepEqual(writes,['POST','POST'])
    assert.equal(await page.evaluate(`return document.querySelectorAll('.comparison-position').length`),0)
    status={...draft(),can_start:false}
    await page.evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.getAttribute('aria-label')==='刷新').click();for(let n=0;n<100&&!document.body.innerText.includes('尚未启动');n++)await new Promise(r=>setTimeout(r,50));`)
    assert.equal(await page.evaluate(`return Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='开始跟踪')`),false)
  }finally{releaseHistory();await page.evaluate(`window.comparisonApp?.unmount()`).catch(()=>{});await page.close();await browser.close()}
})

test('seven strategy chart keeps current returns visible while the white tooltip reads the cursor time',options,async()=>{
  const browser=await browserSession(),page=await browser.page(await browser.context())
  const ids=['buy_hold','donchian','momentum','neutral','aroon_v2','supertrend','ema20_5m','structure_1h']
  const returns=[12345.125,-2.322,0,3.062,0,-3.766,-2.661,0]
  const start=Date.UTC(2017,10,17,4),end=Date.UTC(2026,11,14,12,30)
  const points=[start,(start+end)/2,end].map((time,i)=>({time,...Object.fromEntries(
    ids.map((key,n)=>[key,i===0?0:i===1?-25+n:returns[n]]))}))
  const base=draft()
  const status={...base,can_start:false,status:'running',started_at:start,updated_at:end,timeframe:'1m',
    accounts:[...ids.slice(1),ids[0]].map(id=>({...base.accounts[0],id,return_pct:returns[ids.indexOf(id)],initial_equity:100000}))}
  browser.respond('/api/v1/strategy-comparison',()=>status)
  browser.respond('/api/v1/strategy-comparison/curve',()=>({points}))
  browser.respond('/api/v1/strategy-comparison/fills',()=>({items:[]}))
  browser.respond('/api/v1/strategy-comparison/history',()=>({...status,start,end,bars:4772670,points,fills:[]}))
  try{
    await page.viewport(1536,920)
    const live=await page.evaluate(`
      const {createApp,createPinia,echarts}=await import('/test/helpers/vuePage.ts')
      await import('/src/style.css')
      await import('/src/styles/workspace-layouts.css')
      const i18n=(await import('/src/i18n/index.ts')).default
      i18n.global.locale.value='zh-CN'
      window.comparisonApp=createApp((await import('/src/views/tools/StrategyComparison.vue')).default).use(createPinia()).use(i18n)
      comparisonApp.mount('#app')
      window.currentChart=()=>echarts.getInstanceByDom(document.querySelector('.returns-chart'))
      window.waitForChart=async()=>{for(let i=0;i<100&&!currentChart()?.getOption()?.series?.[0]?.data.length;i++)await new Promise(r=>setTimeout(r,50))}
      window.legend=()=>Array.from(document.querySelectorAll('.returns-legend button'))
      window.fits=()=>legend().length===8&&legend().every(b=>b.scrollWidth<=b.clientWidth+1&&b.getBoundingClientRect().right<=innerWidth)
      await waitForChart()
      const c=currentChart(),option=c.getOption()
      window.readHover=async()=>{
        const chart=currentChart()
        const [x,y]=chart.convertToPixel({seriesIndex:0},chart.getOption().series[0].data[1])
        chart.getZr().handler.dispatch('mousemove',{zrX:x,zrY:y})
        for(let n=0;n<30&&!document.querySelector('.returns-tooltip');n++)await new Promise(r=>setTimeout(r,30))
        const tip=document.querySelector('.returns-tooltip')
        return {color:getComputedStyle(tip.parentElement).backgroundColor,visible:tip.getBoundingClientRect().height>0,
          values:Array.from(tip.querySelectorAll('strong'),el=>el.textContent),
          negative:getComputedStyle(tip.querySelector('strong')).color,
          unfaded:chart.getModel().getSeries().every(s=>!s.isBlurred&&s.get('emphasis.disabled')===true)}
      }
      const hover=await readHover()
      return {fits:fits(),values:legend().map(b=>b.querySelector('strong').innerText),
        scale:option.yAxis[0].type,hover,labels:legend().map(b=>b.querySelector('span').textContent),
        colors:legend().slice(0,3).map(b=>getComputedStyle(b.querySelector('strong')).color===getComputedStyle(b).color?'neutral':getComputedStyle(b.querySelector('strong')).color),
        first:document.querySelector('.strategy-table-panel tbody th').innerText.trim(),
        matches:legend().every((b,i)=>b.querySelector('path').getAttribute('stroke')===option.series[i].lineStyle.color)}
    `)
    const hover={color:'rgb(255, 255, 255)',visible:true,values:ids.map((_,n)=>(-25+n)+'%'),negative:'rgb(242, 54, 69)',unfaded:true}
    assert.deepEqual(live,{fits:true,values:returns.map(v=>v.toLocaleString('en-US')+'%'),scale:'value',hover,matches:true,
      labels:['买入持有','唐奇安趋势跟随','时间序列动量组合','中性区时间序列动量','Aroon 趋势策略','超级趋势＋动量退出','EMA20通道突破','技术分析'],
      colors:['rgb(8, 153, 129)','rgb(242, 54, 69)','neutral'],first:'买入持有'})
    const history=await page.evaluate(`
      document.querySelector('#comparison-tab-history').click()
      await (await import('/test/helpers/vuePage.ts')).nextTick()
      await waitForChart()
      const c=currentChart(),option=c.getOption()
      const view={fits:fits(),scale:option.yAxis[0].type,middle:option.series[0].data[1][1],hover:await readHover(),
        readout:legend()[0].querySelector('strong').innerText,
        basis:document.body.innerText.includes('4,772,670 根 1 分钟线'),name:option.series[5].name}
      legend()[4].dispatchEvent(new MouseEvent('click',{detail:2}))
      await new Promise(r=>setTimeout(r,50))
      view.visible=c.getModel().getSeries().filter(s=>!c.getModel().isSeriesFiltered(s)).map(s=>s.id)
      const button=text=>Array.from(document.querySelectorAll('.strategy-ranges button')).find(b=>b.innerText===text)
      button('显示全部曲线').click()
      button('对数刻度').click()
      await new Promise(r=>setTimeout(r,50))
      view.linear=c.getOption().series[0].data[1][1]
      view.restored=legend().every(b=>b.getAttribute('aria-pressed')==='true')
      return view
    `)
    assert.deepEqual(history,{fits:true,scale:'log',middle:.75,hover,readout:'12,345.125%',basis:true,
      name:'超级趋势＋动量退出',visible:['aroon_v2'],linear:-25,restored:true})
    await page.viewport(375,800)
    assert.ok(await page.evaluate('await new Promise(r=>setTimeout(r,150));return fits()'))
  }finally{await page.evaluate('window.comparisonApp?.unmount()').catch(()=>{});await page.close();await browser.close()}
})

test('dense comparison curves sample to screen width and restore detail on zoom without changing source data',options,async()=>{
  const browser=await browserSession(),page=await browser.page(await browser.context())
  try{
    await page.viewport(420,850,1)
    await page.evaluate(`
      const {createApp,createPinia}=await import('/test/helpers/vuePage.ts');
      await import('/src/style.css');
      const i18n=(await import('/src/i18n/index.ts')).default;
      const sleeves=['donchian','momentum','neutral','aroon_v2','supertrend','buy_hold'];
      window.denseComparisonPoints=Array.from({length:12000},(_,i)=>Object.fromEntries([
        ['time',1700000000000+i*60000],...sleeves.map((key,n)=>[key,
          key==='neutral'&&(i<500||i>=5500&&i<5600||i===6173)?null:
          i===4093?100:i===8393?-100:Math.sin(i/211+n)+i/1000])
      ]));
      window.denseComparisonApp=createApp((await import('/src/components/strategyComparison/ComparisonReturnsChart.vue')).default,
        {points:denseComparisonPoints,sleeves,startedAt:1700000000000,mode:'live'}).use(createPinia()).use(i18n);
      denseComparisonApp.mount('#app');
      for(let n=0;n<100&&!document.querySelector('.returns-chart canvas');n++)await new Promise(r=>setTimeout(r,50));
      window.curveSample=async()=>{
        const {echarts}=await import('/test/helpers/vuePage.ts');
        const chart=echarts.getInstanceByDom(document.querySelector('.returns-chart'));
        return {width:chart.getWidth(),source:chart.getOption().series[0].data.length,
          series:chart.getModel().getSeries().map(series=>{
            const data=series.getData(),dimension=data.mapDimension('y');
            const indices=Array.from({length:data.count()},(_,i)=>data.getRawIndex(i));
            return {count:data.count(),first:indices[0],last:indices.at(-1),peak:indices.includes(4093),trough:indices.includes(8393),
              gap:indices.some((index,i)=>index>=5500&&index<5600&&!Number.isFinite(data.get(dimension,i))),
              isolatedGap:indices.includes(6173)};
          })};
      };
    `)
    const narrow=await page.evaluate(`return await curveSample()`)
    assert.equal(narrow.source,12000)
    assert.ok(narrow.series.every(s=>s.count<900&&s.first===0&&s.last===11999&&s.peak&&s.trough),JSON.stringify(narrow))
    assert.ok(narrow.series[2].gap,JSON.stringify(narrow.series[2]))
    assert.ok(narrow.series[2].isolatedGap,JSON.stringify(narrow.series[2]))
    const zoomed=await page.evaluate(`
      const {echarts}=await import('/test/helpers/vuePage.ts');
      echarts.getInstanceByDom(document.querySelector('.returns-chart')).dispatchAction({type:'dataZoom',startValue:denseComparisonPoints[4000].time,endValue:denseComparisonPoints[4300].time});
      await new Promise(r=>setTimeout(r,100));return await curveSample();
    `)
    assert.ok(zoomed.series.every(s=>s.count===301&&s.first===4000&&s.last===4300&&s.peak),JSON.stringify(zoomed))
    assert.equal(zoomed.source,12000)
    await page.evaluate(`const {echarts}=await import('/test/helpers/vuePage.ts');echarts.getInstanceByDom(document.querySelector('.returns-chart')).dispatchAction({type:'dataZoom',start:0,end:100});`)
    await page.viewport(1280,900,1)
    const wide=await page.evaluate(`await new Promise(r=>setTimeout(r,150));return await curveSample()`)
    assert.ok(wide.series.every((s,i)=>s.count>narrow.series[i].count&&s.count<2000&&s.peak&&s.trough),JSON.stringify(wide))
    assert.equal(await page.evaluate(`return denseComparisonPoints.length`),12000)
  }finally{await page.evaluate(`window.denseComparisonApp?.unmount()`).catch(()=>{});await page.close();await browser.close()}
})

test('representative curve points use their true time spacing and zoom emits actual dates',options,async()=>{
  const browser=await browserSession(),page=await browser.page(await browser.context())
  try{
    const result=await page.evaluate(`
      const {createApp,createPinia,echarts}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      const start=1700000000000,points=[{time:start,momentum:0},{time:start,momentum:-.01},{time:start+60000,momentum:1},{time:start+3600000,momentum:2}];
      window.spacingApp=createApp((await import('/src/components/strategyComparison/ComparisonReturnsChart.vue')).default,
        {points,sleeves:['momentum'],startedAt:start,mode:'live',onDetail:(from,to)=>window.requestedRange=[from,to]}).use(createPinia()).use(i18n);
      spacingApp.mount('#app');for(let i=0;i<100&&!document.querySelector('.returns-chart canvas');i++)await new Promise(r=>setTimeout(r,30));
      const chart=echarts.getInstanceByDom(document.querySelector('.returns-chart'));
      const pixel=time=>chart.convertToPixel({xAxisIndex:0},time),first=pixel(start),last=pixel(start+3600000),near=pixel(start+60000);
      chart.dispatchAction({type:'dataZoom',start:25,end:75});
      await new Promise(r=>setTimeout(r,50));
      return {axis:chart.getOption().xAxis[0].type,ratio:(near-first)/(last-first),range:requestedRange,start};
    `)
    assert.equal(result.axis,'time')
    assert.ok(Math.abs(result.ratio-1/60)<.0001,JSON.stringify(result))
    assert.deepEqual(result.range,[result.start+900000,result.start+2700000])
  }finally{await page.evaluate(`window.spacingApp?.unmount()`).catch(()=>{});await page.close();await browser.close()}
})
