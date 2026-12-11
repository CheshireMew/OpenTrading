import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'

let session
after(async()=>{await session?.close()})
const browser={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER}
const fixture=`
  window.cell=workspace.active;window.chart=cell.chart;
  window.prices=[100,103,102.9,101,98,100,105,110,105,111,104,108,112.75];
  window.start=Math.floor((Date.now()-86400000)/3600000)*3600000;
  window.source=prices.map((close,i)=>({time:start+i*3600000,closeTime:start+(i+1)*3600000,open:close,high:close,low:close,close,volume:2,closed:true}));
  await chart.setMarket({data:source});await chart.historyComplete();await settle();
  window.choose=async type=>{cell.setPriceStyle(type);renderer().frameRecentCandles();await settle();if(renderer().priceChartStatus?.error)throw Error(renderer().priceChartStatus.error);};
`;
test('native type menu renders every keyed price chart and aligns Pine, drawings and CSV at repeated real times',browser,async()=>{
  session??=await browserSession({publicSite:false});const context=await session.context(),page=await session.page(context)
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      ${fixture}
      const {buildPriceChart}=await import('/src/modules/chartWorkspace/priceCharts.mjs');
      const {chartCsv}=await import('/src/modules/chartWorkspace/chartExport.ts');
      const {deserializeDrawing}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const menus=[];document.querySelector('.vela-widget-style').click();await settle();
      for(const type of ['Renko','Range','新价线','Kagi','点数'])menus.push(document.body.textContent.includes(type));
      document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      const checks=[];
      for(const type of ['renko','range','linebreak','kagi','pnf']){
        chart.renderer.applyConfig({chartTypes:{[type]:{boxSize:1,rangeTicks:200,reversal:3,lines:3,source:'close',method:'traditional'}}});
        await choose(type);
        const bars=renderer().drawingBars,expected=buildPriceChart(source,{type,boxSize:1,tickSize:.01,rangeTicks:200,timeframe:'1h'});
        checks.push({type,count:bars.length,expected:expected.bars.length,times:bars.every(b=>source.some(s=>s.time===b.time)),distinct:renderer().coords.barCount===bars.length,finite:renderer().coords.visibleLogicalRange()});
      }
      await choose('renko');
      const failures=[];chart.on('error',error=>failures.push(String(error.message??error)));
      const handle=chart.addIndicator('//@version=6\\nindicator("Brick checks",overlay=true)\\nplot(close,title="Close")\\nplot(bar_index,title="Index")\\nplot(ta.sma(close,3),title="SMA")\\nplot(request.security(ticker.standard(syminfo.tickerid),timeframe.period,close),title="Raw")',{language:'pine'});
      await waitFor(()=>chart.renderer.get('opentrading.exportSeries').some(s=>s.id.startsWith(handle.id+':')&&s.points.length===renderer().drawingBars.length)||failures.length).catch(error=>{throw Error(error.message+' '+JSON.stringify({id:handle.id,bars:renderer().drawingBars.length,source:handle.source,series:chart.renderer.get('opentrading.exportSeries').map(s=>({id:s.id,n:s.points.length})),failures,errors}));});
      if(failures.length)throw Error(failures.join(';'));
      const bars=renderer().drawingBars,series=chart.renderer.get('opentrading.exportSeries').filter(s=>s.id.startsWith(handle.id+':'));
      const timeline=chart.renderer.get('opentrading.priceTimeline'),points=[timeline.pointAt(0,100),timeline.pointAt(1,102)];
      const line=chart.drawings.add('trendline',{anchors:points});
      const doc=line.serialize(),projector=renderer().drawingProjector(),geometry=deserializeDrawing(doc).handlePoints(projector).flat();
      const logical=doc.anchors.map(p=>timeline.pointLogical(p)),time=doc.anchors.map(p=>p.time);
      const rawSeries=await chart.orchestrator.fetchSeries(cell.symbol,cell.timeframe,{from:source[0].time,to:source.at(-1).closeTime,limit:1000});
      return {menus,checks,series,rawClose:rawSeries.at(-1).close,bars:JSON.parse(JSON.stringify(bars)),logical,time,geometry,csv:chartCsv(cell),errors,failures,note:document.querySelector('.cw-price-chart-note').textContent};
    `)
    assert.ok(result.menus.every(Boolean),JSON.stringify(result.menus))
    for(const check of result.checks){assert.equal(check.count,check.expected,check.type);assert.ok(check.count>0&&check.times&&check.distinct,check.type)}
    const closes=result.series.find(s=>s.title.endsWith('/ Close')),indices=result.series.find(s=>s.title.endsWith('/ Index')),sma=result.series.find(s=>s.title.endsWith('/ SMA'))
    assert.deepEqual(closes.points.map(p=>p.value),result.bars.map(b=>b.close))
    assert.deepEqual(indices.points.map(p=>p.value),result.bars.map((_,i)=>i))
    assert.equal(result.series.find(s=>s.title.endsWith('/ Raw')).points.at(-1).value,result.rawClose);assert.notEqual(result.rawClose,result.bars.at(-1).close)
    for(let i=2;i<result.bars.length;i++)assert.ok(Math.abs(sma.points[i].value-result.bars.slice(i-2,i+1).reduce((sum,b)=>sum+b.close,0)/3)<1e-8)
    assert.equal(result.time[0],result.time[1]);assert.equal(result.logical.length,2)
    // Drawing anchors round-trip through pixels, so allow floating-point noise in logical positions.
    result.logical.forEach((value,index)=>assert.ok(Math.abs(value-index)<1e-9,`anchor ${index}: ${value}`))
    assert.ok(result.geometry[2]>result.geometry[0])
    const rows=result.csv.replace(/^\uFEFF/,'').split('\r\n').map(row=>row.split(',')),header=rows[0],column=header.findIndex(c=>c.endsWith('/ Index'))
    assert.ok(header.includes('bar_key'));assert.deepEqual(rows.slice(1).map(row=>Number(row[column])),result.bars.map((_,i)=>i));assert.ok(result.note.includes('原始行情'))
    assert.deepEqual(result.errors,[]);assert.deepEqual(result.failures,[])
  }finally{await page.close()}
})

test('empty price histories and invalid sizes clear stale readings and recover waiting studies',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      ${fixture}
      const failures=[];chart.on('error',error=>failures.push(String(error.message??error)));
      chart.renderer.applyConfig({chartTypes:{renko:{method:'traditional',boxSize:100000,source:'close'}}});await choose('renko');
      const handle=chart.addIndicator(['//@version=6','indicator("Waiting")','plot(close,"Close")'].join(String.fromCharCode(10)),{language:'pine'});
      await waitFor(()=>!!handle.source);await settle();
      const empty=renderer().drawingBars.length;
      chart.renderer.applyConfig({chartTypes:{renko:{boxSize:1}}});
      const series=()=>chart.renderer.get('opentrading.exportSeries').filter(s=>s.id.startsWith(handle.id+':'));
      await waitFor(()=>series()[0]?.points.length===renderer().drawingBars.length&&renderer().drawingBars.length>0);await settle();
      const recovered=series()[0].points.length;
      chart.renderer.applyConfig({chartTypes:{renko:{boxSize:0}}});await settle();
      const error=renderer().priceChartStatus?.error,cleared=series().every(s=>s.points.length===0),invalid=renderer().drawingBars.length;
      chart.renderer.applyConfig({chartTypes:{renko:{boxSize:2}}});
      await waitFor(()=>series()[0]?.points.length===renderer().drawingBars.length&&renderer().drawingBars.length>0);await settle();
      return {empty,recovered,error,cleared,invalid,final:renderer().drawingBars.length,status:renderer().priceChartStatus,errors,failures};
    `)
    assert.equal(result.empty,0);assert.ok(result.recovered>0);assert.equal(result.error,'priceChartInvalidSettings');assert.equal(result.invalid,0);assert.equal(result.cleared,true);assert.ok(result.final>0);assert.equal(result.status.error,undefined);assert.deepEqual(result.failures,[]);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('replay keeps price projections behind its clock and restores the same chart and real-price account',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const chart=workspace.active.chart,cell=workspace.active,replay=setup.chart.replay;
      chart.renderer.applyConfig({chartTypes:{renko:{method:'traditional',boxSize:1,source:'ohlc'}}});cell.setPriceStyle('renko');
      await replay.start(replayStart+17*60000,false,{exact:true});await setup.chart.journal.ready;await settle();
      if(replay.error.value||renderer().priceChartStatus?.error)throw Error(replay.error.value||renderer().priceChartStatus.error);
      replay.amount.value=100;if(!replay.place(1,'market'))throw Error(replay.error.value);
      await replay.step();await settle();
      const at=replay.now.value,price=replay.account.price,fill=replay.account.position.price,raw=JSON.parse(JSON.stringify(replay.visibleBars)),bars=JSON.parse(JSON.stringify(renderer().drawingBars));
      const saved=setup.chart.snapshot();await setup.chart.journal.flush();await replay.exit();setup.chart.restore({state:JSON.parse(JSON.stringify(saved))});
      await waitFor(()=>replay.active.value&&!replay.loading.value);await settle();
      const {buildPriceChart}=await import('/src/modules/chartWorkspace/priceCharts.mjs'),expected=buildPriceChart(raw,{type:'renko',boxSize:1,tickSize:.01,source:'ohlc',timeframe:'1h'});
      return {at,restoredAt:replay.now.value,price,fill,bars,expected:expected.bars,restored:JSON.parse(JSON.stringify(renderer().drawingBars)),restoredFill:replay.account.position.price,style:workspace.active.chart.renderer.get('priceStyle'),errors};
    `)
    assert.equal(result.at,result.restoredAt);assert.equal(result.price,result.fill);assert.equal(result.restoredFill,result.fill);assert.equal(result.style,'renko');assert.deepEqual(result.bars,result.expected);assert.deepEqual(result.restored,result.bars);assert.ok(result.bars.every(bar=>bar.time<=result.at));assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('source ticks retract projections, preserve raw events and use actual quotes for paper fills',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      ${fixture}
      chart.renderer.applyConfig({chartTypes:{renko:{method:'traditional',boxSize:1,source:'close'}}});await choose('renko');
      const failures=[];chart.on('error',error=>failures.push(String(error.message??error)));
      const script=['//@version=6','indicator("Realtime bricks",overlay=true)','plot(close,"Close")','plot(bar_index,"Index")','plot(barstate.isnew?1:0,"New")','plot(barstate.isconfirmed?1:0,"Confirmed")','plot(chart.is_renko?1:0,"Renko")','plot(time_close,"End")','plotshape(bar_index%2==0,style=shape.circle)','bgcolor(bar_index%2==0?color.red:na)','barcolor(bar_index%2==0?color.blue:color.red)'].join(String.fromCharCode(10));
      const handle=chart.addIndicator(script,{language:'pine'}),series=()=>chart.renderer.get('opentrading.exportSeries').filter(s=>s.id.startsWith(handle.id+':'));
      const settled=async()=>{await waitFor(()=>series().some(s=>s.title.endsWith('/ Index')&&s.points.length===renderer().drawingBars.length)||failures.length);if(failures.length)throw Error(failures.join(';'));await settle();};
      await settled();const initial=renderer().drawingBars.length,raw=[];chart.on('bar',bar=>raw.push({...bar}));
      const live={...source.at(-1),time:source.at(-1).closeTime,closeTime:source.at(-1).closeTime+3600000,open:115.75,high:115.75,low:115.75,close:115.75,volume:3,closed:false};
      chart.orchestrator.applyBar(live);await settled();const expanded=JSON.parse(JSON.stringify(renderer().drawingBars));
      chart.orchestrator.applyBar({...live,open:114.2,high:114.2,low:114.2,close:114.2,volume:4});await settled();
      const projected=JSON.parse(JSON.stringify(renderer().drawingBars)),projectedSeries=series();
      chart.orchestrator.applyBar({...live,open:114.2,high:114.2,low:114.2,close:114.2,volume:5,closed:true});await settled();await waitFor(()=>series().find(s=>s.title.endsWith('/ Confirmed'))?.points.at(-1)?.value===1);
      const confirmed=JSON.parse(JSON.stringify(renderer().drawingBars)),model=renderer().scene.indicators.get(handle.id);
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');chartApi.quotes=async ids=>ids.map(id=>({id,price:114.2,updated_at:Date.now()}));
      const paper=setup.chart.paper;await paper.initialize();paper.setInitialBalance(1000);paper.amount.value=100;
      if(!await paper.place(1,'market'))throw Error(paper.error.value);await setup.chart.journal.flush();
      return {initial,expanded,projected,confirmed,raw,projectedSeries,confirmedSeries:series(),markers:model.labels.map(label=>({x:label.x,xloc:label.xloc})),backgrounds:model.backgrounds.map(span=>({from:span.fromLogical,to:span.toLogical})),colors:chart.renderer.get('opentrading.priceBarColors').size,colorPoints:model.barColors,fill:paper.account.position.price,errors,failures};
    `)
    assert.equal(result.expanded.length,result.initial+3);assert.equal(result.projected.length,result.initial+2)
    assert.ok(result.projected.slice(-2).every(b=>b.projection&&!b.closed));assert.ok(result.confirmed.every(b=>b.closed&&!b.projection))
    assert.deepEqual(result.raw.map(b=>b.close),[115.75,114.2,114.2]);assert.equal(result.fill,114.2);assert.equal(result.confirmed.at(-1).close,114)
    const last=name=>result.projectedSeries.find(s=>s.title.endsWith('/ '+name)).points.at(-1).value
    assert.equal(last('Confirmed'),0);assert.equal(last('New'),1);assert.equal(last('Renko'),1);assert.equal(last('End'),null)
    assert.equal(result.confirmedSeries.find(s=>s.title.endsWith('/ Confirmed')).points.at(-1).value,1)
    assert.equal(result.confirmedSeries.find(s=>s.title.endsWith('/ End')).points.at(-1).value,result.confirmed.at(-1).closeTime)
    assert.ok(result.markers.every(marker=>marker.xloc==='bar_index'));assert.ok(result.markers.some(marker=>marker.x>result.raw.length));assert.ok(result.backgrounds.every(span=>Number.isFinite(span.from)&&span.to>span.from));assert.equal(result.colors,result.confirmed.length,JSON.stringify(result.colorPoints))
    assert.deepEqual(result.errors,[]);assert.deepEqual(result.failures,[])
  }finally{await page.close()}
})

test('type settings, keyed anchors and the logical viewport survive a layout restore and history prepend',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      ${fixture}
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      chart.renderer.applyConfig({chartTypes:{renko:{method:'traditional',boxSize:1,source:'close'}}});await choose('renko');
      renderer().openSettingsDialog();await settle();
      const body=document.querySelector('.vela-dialog--settings');
      const row=[...body.querySelectorAll('.vela-sd-row')].find(node=>node.textContent.includes('价格尺寸')&&node.querySelector('input'));
      if(!row)throw Error('Missing price size row: '+body.textContent);
      const size=row.querySelector('input');size.value='2';size.dispatchEvent(new Event('input',{bubbles:true}));size.dispatchEvent(new Event('change',{bubbles:true}));size.dispatchEvent(new FocusEvent('blur',{bubbles:true}));await settle();
      const changed=chart.renderer.getConfig().chartTypes.renko.boxSize,status=renderer().priceChartStatus;
      body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await settle();
      const timeline=chart.renderer.get('opentrading.priceTimeline');timeline.restore({barSpacing:12,rightOffset:-5});
      const anchors=[timeline.pointAt(2,104),timeline.pointAt(4,100)],drawing=chart.drawings.add('trendline',{anchors}),id=drawing.id;
      const before=JSON.parse(JSON.stringify(chart.drawings.toJSON())),viewport=chart.renderer.get('opentrading.priceTimeline').viewport,snapshot=setup.chart.snapshot();
      chartApi.bars=async query=>({symbol:catalog[0],timeframe:query.timeframe,source:'fixture',bars:source.filter(b=>(query.start===undefined||b.time>=query.start)&&(query.end===undefined||b.time<=query.end))});
      cell.setPriceStyle('candles');setup.chart.restore({state:JSON.parse(JSON.stringify(snapshot))});await workspace.active.chart.historyComplete();await settle();
      const active=workspace.active.chart,restored=active.drawings.toJSON(),position=active.renderer.get('opentrading.priceTimeline');
      const read=()=>restored.drawings.find(d=>d.id===id).anchors.map(p=>position.pointLogical(p));
      const old=read(),oldView=position.viewport,oldBars=renderer().drawingBars;
      const earlier=[{...source[0],time:source[0].time-3600000,closeTime:source[0].time,open:96,high:96,low:96,close:96}];
      active.orchestrator.setBarSeries([...earlier,...source],{preserveView:true});active.orchestrator.notifySessionsBars('complete');await settle();
      const next=active.renderer.get('opentrading.priceTimeline'),after=restored.drawings.find(d=>d.id===id).anchors.map(p=>next.pointLogical(p));
      return {changed,box:status.boxSize,before:before.drawings.find(d=>d.id===id),restored:restored.drawings.find(d=>d.id===id),style:active.renderer.get('priceStyle'),settings:active.renderer.getConfig().chartTypes.renko,viewport,oldView,old,after,oldCount:oldBars.length,newCount:renderer().drawingBars.length,errors};
    `)
    assert.equal(result.changed,2);assert.equal(result.box,2);assert.equal(result.style,'renko');assert.equal(result.settings.boxSize,2)
    assert.deepEqual(result.restored.anchors,result.before.anchors);assert.deepEqual(result.oldView,result.viewport)
    const shift=result.newCount-result.oldCount;assert.ok(shift>0);assert.deepEqual(result.after,result.old.map(n=>n+shift));assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
