import assert from 'node:assert/strict'
import {after, test} from 'node:test'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'

let session
const browser={timeout:60_000,skip:!process.env.OPENTRADING_TEST_BROWSER}
after(async()=>{await session?.close()})
async function page(options) {
  session??=await browserSession({publicSite:false})
  const page=await session.page(await session.context(),options)
  await page.viewport(1440,900)
  assert.deepEqual(await mountWorkspace(page),[])
  return page
}

for(const mode of ['isolated','cross'])test(`margin controls size a ${mode} position and its journal survives a new page through liquidation`,browser,async()=>{
  session??=await browserSession({publicSite:false})
  const context=await session.context();let p=await session.page(context)
  try{
    await p.viewport(1440,900);assert.deepEqual(await mountWorkspace(p),[])
    const opened=await p.evaluate(`
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      window.tradingTicks=new Map();(await import('/src/modules/chartWorkspace/provider.ts')).OpenTradingProvider.prototype.subscribeQuotes=(id,tf,callback)=>{tradingTicks.set(id,callback);return()=>tradingTicks.delete(id)};
      const paper=setup.chart.paper;await waitFor(()=>!paper.loading.value);paper.setInitialBalance(1000);paper.setCosts({maker:0,taker:0,funding:false});
      const ticket=document.querySelector('.cw-ticket');
      const settings=await openTradingSettings('margin');
      const form=settings.querySelector('form'),select=form.querySelector('select');select.value=input.mode;select.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await settle();await closeTradingSettings();
      paper.amount.value=input.mode==='cross'?1000:100;const buy=[...ticket.querySelectorAll('button')].find(node=>node.getAttribute('aria-label')===cw('replayBuy'));buy.click();
      await waitFor(()=>!paper.loading.value&&paper.account.position);await setup.chart.journal.flush();
      const position=paper.account.position;
      return {quantity:position.quantity,price:position.price,collateral:position.margin.collateral,leverage:position.margin.leverage,liquidation:paper.account.liquidationPrice,error:paper.error.value,errors};
    `,{mode})
    assert.equal(opened.error,'');assert.deepEqual(opened.errors,[]);assert.equal(opened.leverage,10)
    const expected=mode==='cross'?1000:100
    assert.ok(Math.abs(opened.quantity*opened.price-expected*10)<.001,JSON.stringify(opened));assert.ok(Math.abs(opened.collateral-expected)<.001)
    await p.close();p=await session.page(context);await p.viewport(1440,900)
    await p.evaluate(`window.tradingTicks=new Map();(await import('/src/modules/chartWorkspace/provider.ts')).OpenTradingProvider.prototype.subscribeQuotes=(id,tf,callback)=>{tradingTicks.set(id,callback);return()=>tradingTicks.delete(id)};`)
    assert.deepEqual(await mountWorkspace(p),[])
    const closed=await p.evaluate(`
      const paper=setup.chart.paper;await waitFor(()=>!paper.loading.value&&paper.account.position);
      const collateral=paper.account.used,leverage=paper.account.margin.leverage;
      tradingTicks.get(catalog[0].id)({price:80,observedAt:Date.now()});await setup.chart.journal.flush();
      const record=setup.chart.journal.records.value.find(row=>row.symbol.id===catalog[0].id);
      const {validatePaperRecords}=await import('/src/modules/chartWorkspace/paperJournalModel.ts');validatePaperRecords([JSON.parse(JSON.stringify(record))]);
      return {collateral,leverage,position:!!paper.account.position,state:record.state,reason:record.fills[0].reason,exit:record.fills[0].exit,bookLeverage:record.placed.margin.leverage,errors};
    `)
    assert.ok(Math.abs(closed.collateral-expected)<.001);assert.equal(closed.leverage,10);assert.equal(closed.bookLeverage,10)
    assert.equal(closed.position,false);assert.equal(closed.state,'closed');assert.equal(closed.reason,'liquidation');assert.equal(closed.exit,80);assert.deepEqual(closed.errors,[])
  }finally{await p.close()}
})

test('tester renders actual broker analytics, benchmark and trade location',browser,async()=>{
  const p=await page()
  try{
    const result=await p.evaluate(`
      const {createApp}=await import('/test/helpers/vuePage.ts');
      const {runPineComputation}=await import('/src/modules/chartWorkspace/pineComputation.mjs');
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const start=Date.UTC(2025,0,31,23,45),step=300000;
      const inputBars=[100,100,110,115].map((close,i)=>({time:start+i*step,closeTime:start+(i+1)*step,open:close,high:close,low:close,close,volume:1,closed:true}));
      const source='//@version=6\\nstrategy("Analytics",initial_capital=10000,commission_type=strategy.commission.percent,commission_value=1)\\nif bar_index==0\\n    strategy.entry("L",strategy.long,qty=1)\\nif bar_index==2\\n    strategy.close("L")';
      const request={script_id:'analytics',script_version:1,script_name:'Analytics',symbol:catalog[0].id,timeframe:'5m',start,end:inputBars.at(-1).closeTime};
      const computed=await runPineComputation({symbol:catalog[0],bars:inputBars,frozen:true,source,request},{hash:async()=>''});
      const report={id:'analytics',request,status:'completed',created_at:start,summary:computed.summary,provenance:computed.provenance};
      chartApi.runPage=async()=>({items:[report],total:1,offset:0,limit:20});chartApi.getRun=async()=>report;
      chartApi.records=async(id,kind,offset=0,limit=200)=>({items:computed[kind].slice(offset,offset+limit),total:computed[kind].length,offset});
      const host=document.createElement('div');host.style.cssText='height:700px;width:1000px';document.body.appendChild(host);
      let located;const tester=createApp((await import('/src/components/chartWorkspace/StrategyTester.vue')).default,{timeframe:'5m',dark:false,symbol:catalog[0],onLocate:value=>located=value}).use(i18n);
      tester.config.errorHandler=e=>errors.push(String(e));tester.mount(host);
      await waitFor(()=>host.querySelector('.chart-legend'));await settle();
      const benchmark=host.querySelector('.benchmark-line')?.textContent;
      const topTab=label=>[...host.querySelectorAll('.tester-result>nav button')].find(button=>button.textContent===label);
      topTab(cw('analysis')).click();await waitFor(()=>host.querySelector('.strategy-analysis'));await settle();
      const statistics=host.querySelector('.strategy-analysis').textContent;
      [...host.querySelectorAll('.strategy-analysis nav button')].find(button=>button.textContent==='月度收益').click();await settle();
      const monthly=host.querySelector('.strategy-analysis').textContent;
      topTab(cw('trades')).click();await waitFor(()=>host.querySelector('.tester-locate'));host.querySelector('.tester-locate').click();
      const answer={benchmark,statistics,monthly,located:{time:located?.time,id:located?.run.id},expected:computed.trades[0].entry_time,errors:[...errors]};
      tester.unmount();host.remove();return answer;
    `)
    assert.match(result.benchmark,/买入/);assert.match(result.statistics,/12.85/);assert.match(result.statistics,/做多/)
    assert.match(result.monthly,/2025-01/);assert.equal(result.located.id,'analytics');assert.equal(result.located.time,result.expected);assert.deepEqual(result.errors,[])
  }finally{await p.close()}
})

test('multi-chart replay shares one clock and restores the exact position and journal',browser,async()=>{
  const p=await page()
  try{
    const result=await p.evaluate(`
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const c=setup.chart,r=c.replay;await c.setLayout('2h');const owner=workspace.cells()[0],peer=workspace.cells()[1];
      await c.selectSymbol(catalog[1].id,peer.id);await c.setPeriod('15',peer.id);workspace.setActiveCell(owner.id);
      await r.setSynchronized(true);await r.start(replayStart+17*60000,false,{exact:true});await settle();
      if(r.error.value)throw Error(r.error.value);
      r.amount.value=200;await c.journal.ready;if(!r.place(1,'market'))throw Error(r.error.value||r.account.lastError);
      r.account.setProtection({stopLoss:98.5},r.now.value);
      workspace.setActiveCell(peer.id);await settle();
      const anchored=owner.host.contains(document.querySelector('.cw-replay-floating'));
      for(let i=0;i<5;i++)await r.step();await settle();
      const views=workspace.cells().map(cell=>({symbol:cell.symbol,bars:WorkspaceRenderer.forHost(cell.host).priceBars.slice(-1)}));
      r.account.setProtection({stopLoss:100.5},r.now.value);await settle();await c.journal.flush();
      const saved=JSON.parse(JSON.stringify(c.snapshot())),checkpoint=saved.replay,recordId=checkpoint.journalRecordId;
      await r.exit();await c.journal.flush();c.restore({state:saved});
      await waitFor(()=>r.active.value&&!r.loading.value&&r.sessionId.value===checkpoint.sessionId&&r.account.position?.enteredAt===checkpoint.account.position.enteredAt);await settle();
      const restored={now:r.now.value,quantity:r.account.position.quantity,entry:r.account.position.price,stop:r.account.position.exits[0].price,speed:r.speed.value,playing:r.playing.value,sync:r.synchronized.value,recordId:r.snapshot()?.journalRecordId};
      await r.step();await c.journal.flush();await c.setLayout('4');await settle();
      const resumed=c.journal.records.value.find(row=>row.id===recordId),expanded=workspace.cells().map(cell=>({symbol:cell.symbol,last:WorkspaceRenderer.forHost(cell.host).priceBars.slice(-1)[0]}));
      return {anchored,views,time:checkpoint.time,restored,expected:checkpoint.account.position,recordId,recordCount:c.journal.records.value.length,resumed:{state:resumed.state,events:resumed.events.map(event=>event.type),fills:resumed.fills.length},expanded,now:r.now.value,errors:[...errors]};
    `)
    assert.equal(result.anchored,true)
    assert.match(result.views[0].symbol,/^replay\d*:/);assert.match(result.views[1].symbol,/^replay\d*:/)
    assert.equal(result.views[0].bars[0].close,101);assert.equal(result.views[1].bars[0].close,201)
    assert.equal(result.restored.now,result.time);assert.equal(result.restored.quantity,result.expected.quantity);assert.equal(result.restored.entry,result.expected.price)
    assert.equal(result.restored.stop,100.5);assert.equal(result.restored.playing,false);assert.equal(result.restored.sync,true);assert.equal(result.restored.recordId,result.recordId)
    assert.equal(result.recordCount,1);assert.equal(result.resumed.state,'closed');assert.equal(result.resumed.fills,1);assert.ok(result.resumed.events.includes('resumed'))
    assert.equal(result.expanded.length,4);assert.ok(result.expanded.every(cell=>/^replay\d*:/.test(cell.symbol)&&cell.last.time<=result.now));assert.deepEqual(result.errors,[])
  }finally{await p.close()}
})

test('the replay calendar selects a pre-1970 day and restores its actual daily account and journal',browser,async()=>{
  const p=await page()
  try{
    const result=await p.evaluate(`
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const c=setup.chart,r=c.replay,info=catalog[2];info.metadata.history_start=Date.UTC(1930,0,1);
      await c.selectSymbol(info.id);await c.setPeriod('D');await settle();
      const launch=[...document.querySelectorAll('.cw-toolbar-action')].find(button=>button.textContent.trim()===cw('replay'));if(!launch)throw Error('Missing replay entry');launch.click();
      await waitFor(()=>document.querySelector('.replay-date-dialog'));
      const dialog=document.querySelector('.replay-date-dialog'),zone=dialog.querySelector('footer span').textContent.trim(),clock=dialog.querySelector('input[type="time"]');
      // The workspace uses Shanghai time; 08:00 selects a UTC daily boundary.
      clock.value='08:00:00';clock.dispatchEvent(new Event('input',{bubbles:true}));
      const year=dialog.querySelector('select[aria-label="'+cw('replayCalendarYear')+'"]'),month=dialog.querySelector('select[aria-label="'+cw('replayCalendarMonth')+'"]');
      year.value='1954';year.dispatchEvent(new Event('change',{bubbles:true}));month.value='5';month.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      const day=document.querySelector('[data-date="1954-06-14"]');if(!day||day.disabled)throw Error('Historical day is unavailable');day.click();
      await waitFor(()=>r.active.value&&!r.loading.value);if(r.error.value)throw Error(r.error.value);
      await c.journal.ready;r.amount.value=200;if(!r.place(1,'market'))throw Error(r.error.value||r.account.lastError);await c.journal.flush();
      const time=r.now.value,saved=JSON.parse(JSON.stringify(r.snapshot())),quantity=r.account.position.quantity,recordId=saved.journalRecordId;
      await r.exit();await r.restoreSession(saved);await settle();if(r.error.value)throw Error(r.error.value);
      const restored={time:r.now.value,quantity:r.account.position?.quantity,recordId:r.snapshot()?.journalRecordId};await r.step();await c.journal.flush();
      return {time,zone,expected:Date.UTC(1954,5,14),minimum:r.minimum.value,quantity,recordId,restored,next:r.now.value,step:r.sourceStep.value,negativeQuery:queries.some(query=>query.symbol===info.id&&query.end<0),bars:renderer().priceBars.slice(-2).map(bar=>bar.time),records:c.journal.records.value.filter(record=>record.id===recordId).length,error:r.error.value,errors:[...errors]};
    `)
    assert.equal(result.time,result.expected);assert.equal(result.minimum,'1930-01-01')
    assert.equal(result.zone,'Asia/Shanghai')
    assert.equal(result.restored.time,result.time);assert.equal(result.restored.quantity,result.quantity);assert.equal(result.restored.recordId,result.recordId)
    assert.equal(result.step,'1d');assert.equal(result.next,result.time+86400000);assert.equal(result.negativeQuery,true)
    assert.ok(result.bars.length>0&&result.bars.every(time=>time<0));assert.equal(result.records,1)
    assert.equal(result.error,'');assert.deepEqual(result.errors,[])
  }finally{await p.close()}
})

test('shrinking a replay layout retains its owner, account and historical clock',browser,async()=>{
  const p=await page()
  try{
    const result=await p.evaluate(`
      const c=setup.chart,r=c.replay;await c.setLayout('2h');const owner=workspace.cells()[1];await c.selectSymbol(catalog[1].id,owner.id);workspace.setActiveCell(owner.id);
      await r.setSynchronized(true);await r.start(replayStart);await r.step();const time=r.now.value;
      await c.setLayout('1');await settle();return {active:r.active.value,time,now:r.now.value,id:r.cellId.value,cell:workspace.active.id,symbol:r.symbol.value.id,chart:workspace.active.symbol,last:renderer().priceBars.slice(-1)[0],error:r.error.value,errors:[...errors]};
    `)
    assert.equal(result.active,true);assert.equal(result.now,result.time);assert.equal(result.id,result.cell);assert.equal(result.symbol,'binance:spot:ETHUSDT')
    assert.match(result.chart,/^replay\d*:binance:spot:ETHUSDT$/);assert.equal(result.last.close,201);assert.equal(result.error,'');assert.deepEqual(result.errors,[])
  }finally{await p.close()}
})

test('Hyperliquid picker, watchlist and layout keep the exchange, spot wire ID and builder',browser,async()=>{
  const p=await page({evaluateTimeout:45_000})
  try{
    const result=await p.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {OpenTradingProvider}=await import('/src/modules/chartWorkspace/provider.ts');
      const contract=dex=>({...catalog[0],id:'hyperliquid:usdm:'+dex+':TSLA',exchange:'hyperliquid',
        symbol:dex+':TSLA',market:'usdm',currency:'USDC',name:dex+':TSLA/USDC',metadata:{basecurrency:'TSLA',mintick:.01}});
      const spot={...catalog[0],id:'hyperliquid:spot:@107',symbol:'HYPEUSDC',name:'HYPE/USDC',exchange:'hyperliquid',
        currency:'USDC',metadata:{basecurrency:'HYPE',mintick:.001}};
      const target=contract('xyz');
      catalog.push(contract('io'),target,spot);
      await setup.chart.refreshCatalog();
      const pick=async(term,watch=false)=>{
        if(watch){setup.searchMode='watchlist';setup.searchOpen=true}
        else document.querySelector('.cw-symbol').click();
        await settle();
        [...document.querySelectorAll('.symbol-filters button')].find(b=>b.textContent==='Hyperliquid').click();
        const input=document.querySelector('.symbol-picker input');
        input.value=term;input.dispatchEvent(new Event('input',{bubbles:true}));await settle();
        const results=[...document.querySelectorAll('.symbol-results button')];
        const labels=results.map(b=>b.textContent);results[0].click();await settle();return labels;
      };
      const labels=await pick('xyz:TSLA');
      await waitFor(()=>workspace.active.symbol==='opentrading:'+target.id);
      await workspace.active.chart.historyComplete();await settle();
      const header=document.querySelector('.cw-symbol').textContent;
      const state=JSON.parse(JSON.stringify(setup.chart.snapshot()));
      await pick('xyz:TSLA',true);
      await waitFor(()=>setup.watchSymbols.includes(target.id)&&!setup.listsController.pendingWatch.value.length);
      const spotLabels=await pick('HYPE');
      await waitFor(()=>workspace.active.symbol==='opentrading:'+spot.id);
      await setup.chart.setPeriod('15');await workspace.active.chart.historyComplete();await settle();
      const spotLoaded=queries.some(q=>q.symbol===spot.id&&q.timeframe==='15m')&&renderer().drawingBars.length>0;
      await setup.chart.selectSymbol(catalog[0].id);await workspace.active.chart.historyComplete();
      setup.chart.restore({state});await waitFor(()=>workspace.active.symbol==='opentrading:'+target.id);
      await workspace.active.chart.historyComplete();await settle();
      const requests=[],provider=new OpenTradingProvider(()=>{});
      provider.catalog=[{...target,id:'hyperliquid:usdm:TSLA',symbol:'TSLA'}];
      chartApi.symbols=async key=>{requests.push(key);return catalog};
      const resolved=await provider.getSymbolInfo(state.charts[0].symbol);provider.destroy();
      return {labels,header,spotLabels,spotLoaded,requests,restored:workspace.active.symbol,resolved:resolved.tickerid,
        contractLoaded:queries.some(q=>q.symbol===target.id)&&renderer().drawingBars.length>0,errors};
    `)
    assert.equal(result.labels.length,1)
    assert.match(result.labels[0],/xyz:TSLA.*Hyperliquid.*永续/)
    assert.match(result.header,/xyz:TSLA.*Hyperliquid/)
    assert.match(result.spotLabels[0],/HYPE.*Hyperliquid.*现货/)
    assert.ok(result.spotLoaded&&result.contractLoaded)
    assert.deepEqual(result.requests,['hyperliquid:usdm:xyz:TSLA'])
    assert.equal(result.restored,'opentrading:hyperliquid:usdm:xyz:TSLA')
    assert.equal(result.resolved,result.restored)
    assert.deepEqual(result.errors,[])
  }finally{await p.close()}
})

test('keyboard symbol selection keeps the chart and replay account on the same historical instrument',browser,async()=>{
  const p=await page()
  try {
    const result=await p.evaluate(`
      const r=setup.chart.replay;await r.start(replayStart);await settle();
      document.activeElement?.blur();document.querySelector('.vela-workspace').dispatchEvent(new KeyboardEvent('keydown',{key:'E',bubbles:true}));
      await waitFor(()=>document.querySelector('.symbol-results'));await settle();
      const nativePickers=document.querySelectorAll('.vela-sp-row').length;
      const button=[...document.querySelectorAll('.symbol-results button')].find(e=>e.textContent.includes('ETH/USDT'));button.click();
      await waitFor(()=>r.active.value&&!r.loading.value&&r.symbol.value.id===catalog[1].id);await settle();
      await r.step();await settle();
      return {nativePickers,account:r.symbol.value.id,chart:workspace.active.symbol,last:renderer().priceBars.at(-1),now:r.now.value,price:r.account.price,errors};
    `)
    assert.equal(result.nativePickers,0)
    assert.equal(result.account,'binance:spot:ETHUSDT')
    assert.ok(result.chart.endsWith(result.account),result.chart)
    assert.ok(result.last.time<=result.now)
    assert.equal(result.price,201)
    assert.deepEqual(result.errors,[])
  } finally {await p.close()}
})

test('keyboard and range-chip interval changes rebuild the replay view before the next minute',browser,async()=>{
  const p=await page()
  try {
    const result=await p.evaluate(`
      const r=setup.chart.replay;await r.start(replayStart);await settle();
      await keyboardPeriod('15');await waitFor(()=>!r.loading.value&&r.timeframe.value==='15m');await r.step();await settle();
      const changed={cell:workspace.active.timeframe,replay:r.timeframe.value,last:renderer().priceBars.at(-1)};
      const chip=document.querySelector('.vela-bb-range');
      if(!chip)throw Error('Missing one-day range chip');chip.click();
      await waitFor(()=>!r.loading.value&&r.timeframe.value==='1m');await r.step();await settle();
      return {changed,range:{cell:workspace.active.timeframe,replay:r.timeframe.value,last:renderer().priceBars.at(-1)},errors};
    `)
    assert.equal(result.changed.cell,'15')
    assert.equal(result.changed.replay,'15m')
    assert.equal(result.changed.last.closeTime-result.changed.last.time,900000)
    assert.equal(result.range.replay,'1m')
    assert.equal(result.range.last.closeTime-result.range.last.time,60000)
    assert.deepEqual(result.errors,[])
  } finally {await p.close()}
})

test('invalid keyboard intervals and mixed-source synchronization leave every supported chart intact',browser,async()=>{
  const p=await page()
  try {
    const result=await p.evaluate(`
      await keyboardPeriod('2');await settle();const invalid=workspace.active.timeframe;
      await setup.chart.setLayout('2h');const first=workspace.cells()[0],second=workspace.cells()[1];
      await setup.chart.selectSymbol(catalog[2].id,second.id);workspace.setActiveCell(first.id);await settle();
      setup.chart.setSync('timeframe',true);await settle();const rejected=!setup.sync.timeframe;
      await setup.chart.setPeriod('D');setup.chart.setSync('timeframe',true);
      await waitFor(()=>second.timeframe==='D');await setup.chart.setPeriod('5');await settle();
      return {invalid,rejected,periods:workspace.cells().map(c=>c.timeframe),badFetch:queries.some(q=>q.symbol===catalog[2].id&&q.timeframe==='5m'),errors};
    `)
    assert.equal(result.invalid,'60')
    assert.equal(result.rejected,true)
    assert.deepEqual(result.periods,['D','D'])
    assert.equal(result.badFetch,false)
    assert.deepEqual(result.errors,[])
  } finally {await p.close()}
})

test('price style survives symbol picks and a report-only trade links to bounded historical candles',browser,async()=>{
  const p=await page()
  try {
    const result=await p.evaluate(`
      workspace.active.setPriceStyle('heikinashi');await setup.chart.selectSymbol(catalog[1].id);await settle();
      const style=workspace.active.priceStyle;
      setup.bottomTab='tester';await waitFor(()=>document.querySelector('.tester'));await settle();
      const state=document.querySelector('.tester').__vueParentComponent.setupState;
      const run={id:'report',recording:'report',status:'completed',created_at:Date.now(),summary:{},provenance:{recording:'report'},request:{symbol:catalog[0].id,timeframe:'1h',start:replayStart-86400000,end:replayStart+86400000}};
      state.selected=run;state.recordKind='trades';state.records=[{entry_id:'entry',entry_time:replayStart,entry_price:101,size:1,exit_time:replayStart+3600000,exit_price:102,profit:1}];await settle();
      document.querySelector('.tester-locate').click();await waitFor(()=>setup.snapshotRun==='report');await settle();
      return {style,symbol:workspace.active.symbol,range:workspace.active.chart.getVisibleRange(),time:replayStart,bars:renderer().priceBars.length,errors};
    `)
    assert.equal(result.style,'heikinashi')
    assert.ok(result.symbol.endsWith('BTCUSDT'))
    assert.ok(result.range.from<result.time&&result.range.to>result.time)
    assert.ok(result.bars>0&&result.bars<=200)
    assert.deepEqual(result.errors,[])
  } finally {await p.close()}
})

test('indicator templates keep sources, parameters, panes and drawings, support undo, and roll failed studies back',browser,async()=>{
  const p=await page()
  try {
    const result=await p.evaluate(String.raw`
      const {saveIndicatorTemplate,readIndicatorTemplates,applyIndicatorTemplate}=await import('/src/modules/chartWorkspace/indicatorTemplates.ts');
      const cell=workspace.active,chart=cell.chart;
      const ready=handle=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Study did not run')),6000);handle.on('ready',()=>{clearTimeout(timer);resolve()});handle.on('error',({error})=>{clearTimeout(timer);reject(error)})});
      const ma=chart.addNativeIndicator('sma',{inputs:{length:13}});await ready(ma);
      const rsi=chart.addNativeIndicator('rsi');await ready(rsi);
      const pine=chart.addIndicator('//@version=6\nindicator("Frozen study",overlay=true)\nplot(ta.ema(close,7))',{language:'pine'});await ready(pine);
      const drawing=chart.drawings.add('hline',{anchors:[{time:replayStart,price:100}]});
      await saveIndicatorTemplate('Research set',cell);const template=readIndicatorTemplates()[0];
      for(const handle of chart.indicators())handle.remove();await setup.chart.selectSymbol(catalog[1].id);await settle();
      const before=chart.drawings.toJSON();
      const opts={changed:()=>setup.layoutsController.dirty(),failed:()=>{}};
      await applyIndicatorTemplate(cell,template,opts);await settle();
      const applied={count:chart.indicators().length,sma:chart.indicators().find(h=>h.nativeType==='sma').inputValues().length,source:chart.indicators().find(h=>h.source).source,drawings:JSON.stringify(chart.drawings.toJSON())===JSON.stringify(before),symbol:cell.symbol,panes:chart.panes.list().length};
      cell.history.undo();await waitFor(()=>chart.indicators().length===0);await settle();
      cell.history.redo();await waitFor(()=>chart.indicators().length===3);await settle();
      const previous=chart.indicators().map(h=>h.nativeType??h.source).sort();let rejected=false;
      try{await applyIndicatorTemplate(cell,{...template,studies:[{...template.studies[0]},{name:'Broken',source:'//@version=6\nindicator("Broken")\nplot(unknown_function(close))',inputs:{},props:{},hidden:false,pane:0}]},opts)}catch{rejected=true}
      return{applied,rejected,preserved:JSON.stringify(previous)===JSON.stringify(chart.indicators().map(h=>h.nativeType??h.source).sort()),stored:readIndicatorTemplates()[0].studies.length,errors};
    `)
    assert.equal(result.applied.count,3)
    assert.equal(result.applied.sma,13)
    assert.ok(result.applied.source.includes('ta.ema(close,7)'))
    assert.equal(result.applied.drawings,true)
    assert.ok(result.applied.symbol.endsWith('ETHUSDT'))
    assert.ok(result.applied.panes>=2)
    assert.equal(result.rejected,true)
    assert.equal(result.preserved,true)
    assert.equal(result.stored,3)
    assert.deepEqual(result.errors,[])
  } finally {await p.close()}
})

test('the layout picker opens 6 and 16 charts and one-click copy preserves single and multiple chart arrangements',browser,async()=>{
  const p=await page()
  try {
    const result=await p.evaluate(String.raw`
      const {chartCsv}=await import('/src/modules/chartWorkspace/chartExport.ts');
      const first=workspace.active,ma=first.chart.addNativeIndicator('sma',{inputs:{length:3}});
      await new Promise((resolve,reject)=>{ma.on('ready',resolve);ma.on('error',({error})=>reject(error))});await settle();
      const csv=chartCsv(first),header=csv.split('\r\n')[0],rows=csv.split('\r\n');
      const choiceInput=document.querySelector('.cw-layout input[value="g2x3"]');choiceInput.checked=true;choiceInput.dispatchEvent(new Event('change',{bubbles:true}));await waitFor(()=>workspace.cells().length===6);await settle();const six=workspace.cells().length;
      const sixteen=document.querySelector('.cw-layout input[value="g4x4"]');sixteen.checked=true;sixteen.dispatchEvent(new Event('change',{bubbles:true}));await waitFor(()=>workspace.cells().length===16);await Promise.all(workspace.cells().map(c=>c.chart.ready()));await settle();
      const count=workspace.cells().length;
      const copies=[],order=[],descriptor=Object.getOwnPropertyDescriptor(navigator,'clipboard'),shot=workspace.screenshot;
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{write:async items=>{order.push('write');copies.push(await items[0].getType('image/png'))}}});
      workspace.screenshot=function(){order.push('capture');return shot.call(this)};
      try{
        const images=[];
        for(const layout of ['1','2h','2v','4','g2x3','g4x4']){
          await setup.chart.setLayout(layout);await Promise.all(workspace.cells().map(c=>c.chart.historyComplete()));await settle();
          const button=document.querySelector('.cw-copy-chart'),index=copies.length;button.click();await waitFor(()=>copies.length>index);await settle();
          const blob=copies[index],bitmap=await createImageBitmap(blob),grid=workspace.active.host.parentElement.getBoundingClientRect(),dpr=devicePixelRatio;
          const expected=layout==='1'?workspace.active.screenshotCanvas():{width:Math.round(grid.width*dpr),height:Math.round(grid.height*dpr)};
          const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0);
          const cells=workspace.cells().map(cell=>{
            const r=cell.host.getBoundingClientRect(),source=cell.screenshotCanvas(),sample=document.createElement('canvas');
            const left=Math.round((r.left-grid.left)*dpr),top=Math.round((r.top-grid.top)*dpr);
            sample.width=Math.round((r.right-grid.left)*dpr)-left;sample.height=Math.round((r.bottom-grid.top)*dpr)-top;
            const original=sample.getContext('2d');original.drawImage(source,0,0,sample.width,sample.height);let differences=0;
            for(let y=11;y<sample.height-10;y+=23)for(let x=11;x<sample.width-10;x+=19){
              const wanted=original.getImageData(x,y,1,1).data,actual=ctx.getImageData(left+x,top+y,1,1).data;
              if([...wanted].some((v,i)=>Math.abs(v-actual[i])>12))differences++;
            }
            return {differences};
          });
          images.push({layout,type:blob.type,width:bitmap.width,height:bitmap.height,expected:[expected.width,expected.height],cells,copied:button.title==='图表已复制',iconOnly:!button.textContent.trim().replace('图表已复制','')});bitmap.close();
        }
        workspace.maximizeCell(workspace.cells()[5].id);await settle();
        const button=document.querySelector('.cw-copy-chart'),index=copies.length;button.click();await waitFor(()=>copies.length>index);await settle();
        const maximized=await createImageBitmap(copies[index]),source=workspace.cells().find(c=>c.host.style.visibility!=='hidden').screenshotCanvas();
        const max={width:maximized.width,height:maximized.height,expected:[source.width,source.height]};maximized.close();
        const {copyChartImage}=await import('/src/modules/chartWorkspace/chartExport.ts');
        navigator.clipboard.write=async()=>{throw new DOMException('Denied','NotAllowedError')};let denied='';try{await copyChartImage(workspace)}catch(cause){denied=cause.message}
        Object.defineProperty(navigator,'clipboard',{configurable:true,value:undefined});let unsupported='';try{await copyChartImage(workspace)}catch(cause){unsupported=cause.message}
        return{header,rows:rows.length,columns:rows[1].split(','),six,count,images,max,order:order.slice(0,2),denied,unsupported,errors};
      }finally{workspace.screenshot=shot;if(descriptor)Object.defineProperty(navigator,'clipboard',descriptor);else delete navigator.clipboard}
    `)
    assert.ok(result.header.includes('SMA')||result.header.includes('MA'),result.header)
    assert.ok(result.rows>100)
    assert.equal(result.columns[3],'100')
    assert.equal(result.columns[6],'101')
    assert.equal(result.six,6)
    assert.equal(result.count,16)
    assert.deepEqual(result.order,['write','capture'])
    for(const image of result.images){
      assert.equal(image.type,'image/png');assert.ok(image.width>100&&image.height>100)
      assert.ok(Math.abs(image.width-image.expected[0])<=1&&Math.abs(image.height-image.expected[1])<=1,JSON.stringify(image))
      assert.ok(image.cells.every(cell=>cell.differences<6),JSON.stringify(image))
      assert.equal(image.copied,true);assert.equal(image.iconOnly,true)
    }
    assert.deepEqual([result.max.width,result.max.height],result.max.expected)
    assert.match(result.denied,/剪贴板/);assert.match(result.unsupported,/不支持/)
    assert.deepEqual(result.errors,[])
  } finally {await p.close()}
})

test('indicator sets live inside the indicator library and can be saved, searched and applied there',browser,async()=>{
  const p=await page()
  try{
    const result=await p.evaluate(`
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const study=workspace.active.chart.addNativeIndicator('sma',{inputs:{length:7}});await waitFor(()=>workspace.active.chart.inspect().indicators.some(item=>item.id===study.id));await settle();
      const headerTemplate=!![...document.querySelectorAll('.cw-header summary')].find(node=>node.textContent.includes(cw('indicatorTemplates')));
      setup.indicatorsOpen=true;await settle();const dialog=document.querySelector('.indicator-library');
      [...dialog.querySelectorAll('nav button')].find(node=>node.textContent===cw('indicatorTemplates')).click();await settle();
      dialog.querySelector('.cw-template-save').click();await waitFor(()=>document.querySelector('.name-prompt input'));
      const name=document.querySelector('.name-prompt input');name.value='均线组合';name.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.name-prompt').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
      await waitFor(()=>document.querySelector('.cw-study-template-row'));await settle();
      const rows=()=>[...dialog.querySelectorAll('.cw-study-template-row')];const saved=rows().map(node=>node.textContent.trim());
      const search=dialog.querySelector('input[type=search]');search.value='not found';search.dispatchEvent(new Event('input',{bubbles:true}));await settle();const filtered=rows().length;
      search.value='均线';search.dispatchEvent(new Event('input',{bubbles:true}));await settle();const found=rows().length;
      const expected=workspace.active.chart.indicators().length;workspace.active.chart.indicators().forEach(item=>item.remove());
      rows()[0].querySelector('button').click();await waitFor(()=>!document.querySelector('.indicator-library'));await settle();
      return{headerTemplate,saved,filtered,found,expected,applied:workspace.active.chart.indicators().length,length:workspace.active.chart.indicators().find(item=>item.nativeType==='sma')?.inputValues().length,errors};
    `)
    assert.equal(result.headerTemplate,false);assert.deepEqual(result.saved,['均线组合']);assert.equal(result.filtered,0);assert.equal(result.found,1)
    assert.equal(result.applied,result.expected);assert.equal(result.length,7);assert.deepEqual(result.errors,[])
  }finally{await p.close()}
})

test('watchlist sorts live quotes, preserves manual order, groups and flags, and imports both native and TradingView lists',browser,async()=>{
  const p=await page()
  try {
    const result=await p.evaluate(String.raw`
      const c=setup.listsController;
      c.quotes.value=Object.fromEntries(catalog.map((s,i)=>[s.id,{id:s.id,price:[100,200,150][i],change:[2,1,-1][i],change_pct:[2,.5,-.7][i],updated_at:Date.now()}]));await settle();
      const names=()=>[...document.querySelectorAll('.cw-sidebar .watch-symbol')].map(e=>e.lastElementChild.textContent.trim());
      const sort=document.querySelectorAll('.cw-sidebar thead th button')[1];sort.click();await settle();const ascending=names();
      sort.click();await settle();const descending=names();sort.click();await settle();const manual=names();
      const adding=c.addGroup();await waitFor(()=>document.querySelector('.name-prompt input'));
      const field=document.querySelector('.name-prompt input');field.value='Leaders';field.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.name-prompt').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await adding;
      const group=c.settings.value.groups[0];await c.assignGroup(catalog[1].id,group.id);await c.cycleFlag(catalog[0].id);await c.setColumns(['price','currency','updated_at']);await settle();
      const headers=[...document.querySelectorAll('.cw-sidebar thead th')].map(e=>e.textContent.trim());
      const {importWatchlist,watchlistText}=await import('/src/modules/chartWorkspace/watchlistModel.ts');
      const native=importWatchlist(JSON.stringify({format:'opentrading-watchlist',version:1,name:'Imported',data:c.watchlist.value.data}),catalog,'fallback');
      const tv=importWatchlist('BINANCE:BTCUSDT,###Leaders,BINANCE:ETHUSDT',catalog,'TV');
      const roundtrip=importWatchlist(watchlistText(tv.data,catalog),catalog,'TV');
      let unknown=false;try{importWatchlist('BINANCE:DOESNOTEXIST',catalog,'Bad')}catch(error){unknown=error.message==='watchImportUnknown'}
      await c.createList(native.name,native.data);await settle();
      const imported={groups:c.settings.value.groups.map(g=>g.name),flag:c.settings.value.flags[catalog[0].id],columns:[...c.settings.value.columns],symbols:[...c.watchSymbols.value]};
      const id=c.settings.value.groups[0].id;await c.removeGroup(id);await settle();
      return{ascending,descending,manual,headers,imported,unknown,tv:tv.data.symbols,roundtrip:roundtrip.data.symbols,remaining:c.watchSymbols.value.length,groups:c.settings.value.groups.length,errors};
    `)
    assert.deepEqual(result.ascending,['BTCUSDT','EURUSD','ETHUSDT'])
    assert.deepEqual(result.descending,['ETHUSDT','EURUSD','BTCUSDT'])
    assert.deepEqual(result.manual,['BTCUSDT','ETHUSDT','EURUSD'])
    assert.ok(result.headers.includes('报价币种'))
    assert.deepEqual(result.imported.groups,['Leaders'])
    assert.equal(result.imported.flag,'#e74c3c')
    assert.deepEqual(result.imported.columns,['price','currency','updated_at'])
    assert.equal(result.imported.symbols.length,3)
    assert.equal(result.unknown,true)
    assert.deepEqual(result.tv,result.roundtrip)
    assert.equal(result.remaining,3)
    assert.equal(result.groups,0)
    assert.deepEqual(result.errors,[])
  } finally {await p.close()}
})

test('same-symbol drawings synchronize edits and removals across market switches, reloads and pooled charts',browser,async()=>{
  const p=await page()
  try {
    const result=await p.evaluate(`
      await setup.chart.setLayout('4');await Promise.all(workspace.cells().map(c=>c.chart.historyComplete()));
      const first=workspace.cells()[0],second=workspace.cells()[1],third=workspace.cells()[2];
      await setup.chart.selectSymbol(catalog[1].id,third.id);setup.chart.setSync('drawings',true);await settle();
      const drawing=first.chart.drawings.add('trendline',{anchors:[{time:replayStart,price:100},{time:replayStart+3600000,price:102}]});await settle();
      const created=workspace.cells().map(c=>c.chart.drawings.all().length);
      await setup.chart.selectSymbol(catalog[1].id,second.id);
      first.chart.drawings.update(drawing.id,{anchors:[{time:replayStart,price:110},{time:replayStart+3600000,price:112}]});await settle();
      await setup.chart.selectSymbol(catalog[0].id,second.id);await setup.chart.selectSymbol(catalog[0].id,third.id);await settle();
      const edited=workspace.cells().map(c=>c.chart.drawings.all().map(d=>d.anchors[0].price));
      const saved=JSON.parse(JSON.stringify(setup.chart.snapshot()));setup.chart.restore({state:saved});await Promise.all(workspace.cells().map(c=>c.chart.historyComplete()));await settle();
      const restored=workspace.cells().map(c=>c.chart.drawings.all().length),ids=workspace.cells().map(c=>c.chart.drawings.all()[0]?.props.__opentradingSync);
      await setup.chart.setLayout('1');workspace.active.chart.drawings.remove(drawing.id);await settle();
      const deleted=JSON.parse(JSON.stringify(setup.chart.snapshot()));setup.chart.restore({state:deleted});await settle();
      await setup.chart.setLayout('4');await Promise.all(workspace.cells().map(c=>c.chart.historyComplete()));await settle();
      return{created,edited,restored,ids,removed:workspace.cells().map(c=>c.chart.drawings.all().length),enabled:setup.sync.drawings,errors};
    `)
    assert.deepEqual(result.created,[1,1,0,1])
    assert.deepEqual(result.edited,[[110],[110],[110],[110]])
    assert.deepEqual(result.restored,[1,1,1,1])
    assert.ok(result.ids[0])
    assert.equal(new Set(result.ids).size,1)
    assert.deepEqual(result.removed,[0,0,0,0])
    assert.equal(result.enabled,true)
    assert.deepEqual(result.errors,[])
  } finally {await p.close()}
})
