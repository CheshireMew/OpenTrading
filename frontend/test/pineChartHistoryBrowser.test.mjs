import test from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
const options={timeout:40_000,skip:!process.env.OPENTRADING_TEST_BROWSER}

test('the chart worker calculates visible daily candles, caches a past window and keeps the live state',options,async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:30_000})
  t.after(async()=>{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()})
  assert.deepEqual(await mountWorkspace(page),[])
  const result=await page.evaluate(`
    const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts');
    const engine=new OpenTradingPineEngine(()=>catalog),day=86400000,start=Math.floor(Date.now()/day)*day-5000*day;
    const make=index=>({time:start+index*day,closeTime:start+(index+1)*day,open:100,high:102,low:99,close:101,volume:1,closed:true});
    let bars=Array.from({length:5000},(_,index)=>make(index)),session,deliver,fail;
    const prepared=await engine.prepare(['//@version=6','indicator("Chart history")','var int count=0','count+=1','plot(count,"Count")'].join(String.fromCharCode(10)),'visible-history');
    const models=[],failures=[],next=()=>new Promise((resolve,reject)=>{deliver=resolve;fail=reject});
    const value=model=>model.series.find(series=>series.title==='Count').points.at(-1).value;
    let pending=next();
    try{
      session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol:'opentrading:'+catalog[0].id,timeframe:'D',symbolInfo:catalog[0].metadata},
        visibleRange:{left:bars[4900].time,right:bars[4999].time},mode:'live'},{onModel:model=>{models.push(value(model));deliver(model)},onError:error=>{failures.push(error.message);fail(error)}});
      const initial=value(await pending);pending=next();session.setVisibleRange({left:bars[1000].time,right:bars[1100].time});
      const historical=value(await pending);await new Promise(resolve=>setTimeout(resolve,20));
      bars.push(make(5000),make(5001));session.notifyBars();await new Promise(resolve=>setTimeout(resolve,1400));
      const stayedHistorical=models.at(-1);pending=next();session.setVisibleRange({left:bars[4900].time,right:bars.at(-1).time});
      let resumed=value(await pending);if(resumed!==602){pending=next();resumed=value(await pending)}
      pending=next();session.setVisibleRange({left:bars[1010].time,right:bars[1110].time});const cached=value(await pending);
      return {initial,historical,stayedHistorical,resumed,cached,failures};
    }finally{session?.stop();engine.terminate()}
  `)
  assert.deepEqual(result,{initial:600,historical:729,stayedHistorical:729,resumed:602,cached:729,failures:[]})
})

test('the worker invalidates revised history and bounds rolling plots without resetting state',options,async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:30000})
  t.after(async()=>{await page.close();await browser.close()})
  const result=await page.evaluate(`
    const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts');
    const engine=new OpenTradingPineEngine(),step=900000,start=Date.UTC(2024,0,1);
    const make=i=>({time:start+i*step,closeTime:start+(i+1)*step,open:100+i,high:102+i,low:99+i,close:101+i,volume:1,closed:true});
    const rows=Array.from({length:5000},(_,i)=>make(i));rows.at(-1).closed=false;
    const source=['//@version=6','indicator("Rolling")','var int count=0','count+=1','plot(close,"Close")','plot(count,"Count")'].join(String.fromCharCode(10));
    const prepared=await engine.prepare(source,'rolling'),range=(a,b)=>({left:rows[a].time,right:rows[b].time});
    const latest=()=>range(rows.length-100,rows.length-1),past=range(1100,1200);
    const mid=model=>model.series[0].points.find(point=>point.time===rows[1150].time)?.value;
    let session,receive,fail;
    const next=action=>new Promise((resolve,reject)=>{receive=resolve;fail=reject;action()});
    try{
      await next(()=>{session=engine.execute({prepared,bars:rows,getBars:()=>rows,market:{symbol:'TEST',timeframe:'15'},visibleRange:latest(),mode:'static'},
        {onModel:model=>receive(model),onError:error=>fail(error)})});
      const before=mid(await next(()=>session.setVisibleRange(past)));
      await next(()=>session.setVisibleRange(latest()));
      rows[1150]={...rows[1150],close:1250.5};rows[4999]={...rows[4999],close:5100.25};
      await next(()=>session.notifyBars('complete'));
      const corrected=mid(await next(()=>session.setVisibleRange(past)));
      await next(()=>session.setVisibleRange(latest()));
      const sizes=[];let last;
      for(let n=0;n<8;n++){
        rows.at(-1).closed=true;
        for(let j=0;j<1000;j++)rows.push(make(rows.length));
        rows.at(-1).closed=false;
        last=await next(()=>{session.setVisibleRange(latest());session.notifyBars('update')});
        sizes.push(last.series[0].points.length);
      }
      const wider=await next(()=>session.setVisibleRange(range(rows.length-900,rows.length-1)));
      await next(()=>session.setVisibleRange(past));
      rows[1150]={...rows[1150],close:1250.75};
      const editedInPlace=mid(await next(()=>session.notifyBars('complete')));
      rows.at(-1).closed=true;
      for(let j=0;j<250;j++)rows.push(make(rows.length));
      rows.at(-1).closed=false;
      const resumed=await next(()=>{session.notifyBars('update');session.setVisibleRange(latest())});
      return {before,corrected,sizes,last:last.series[0].points.at(-1).value,count:last.series[1].points.at(-1).value,
        extended:wider.series[0].points.some(p=>p.time===rows[12100].time),after:wider.series[1].points.at(-1).value,
        editedInPlace,resumed:resumed.series[1].points.at(-1).value};
    }finally{session?.stop();engine.terminate()}
  `)
  assert.deepEqual(result,{before:1251,corrected:1250.5,sizes:Array(8).fill(600),last:13100,count:8600,extended:true,after:8600,
    editedInPlace:1250.75,resumed:8850})
})

test('a forming minute from the real stream updates a Pine intrabar array without a primary-chart tick',options,async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:30_000})
  t.after(async()=>{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()})
  assert.deepEqual(await mountWorkspace(page),[])
  const result=await page.evaluate(`
    const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts');
    const {sharedMarketStream}=await import('/src/modules/chartWorkspace/marketStream.ts');
    const subscriptions=new Map();sharedMarketStream.subscribe=(symbol,timeframe,listener)=>{subscriptions.set(timeframe,listener);return ()=>subscriptions.delete(timeframe)};
    const engine=new OpenTradingPineEngine(()=>catalog),minute=60000,start=Math.floor(Date.now()/300000)*300000-700*300000;
    const bars=Array.from({length:701},(_,index)=>({time:start+index*300000,closeTime:start+(index+1)*300000,open:100,high:102,low:99,close:101,volume:1,closed:index!==700}));
    const rows=Array.from({length:3501},(_,index)=>({time:start+index*minute,closeTime:start+(index+1)*minute,open:100,high:102,low:99,close:101,volume:1,closed:index!==3500}));
    const source=['//@version=6','indicator("Forming minute")','[times,prices]=request.security_lower_tf(syminfo.tickerid,"1",[time,close])',
      'var int count=0','count+=1','var float confirmedTotal=0','if barstate.isconfirmed and array.size(prices)>0','    confirmedTotal+=array.last(prices)',
      'plot(confirmedTotal,"Confirmed total")','plot(array.size(prices),"Minutes")','plot(array.size(prices)>0?array.last(prices):na,"Price")','plot(count,"Count")'].join(String.fromCharCode(10));
    const prepared=await engine.prepare(source,'forming-minute'),failures=[];
    let deliver,fail,session,accept=()=>true;const next=(predicate=()=>true)=>new Promise((resolve,reject)=>{deliver=resolve;fail=reject;accept=predicate});
    const read=model=>Object.fromEntries(model.series.map(series=>[series.title,series.points.at(-1).value]));
    let pending=next();
    try{
      session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol:'opentrading:'+catalog[0].id,timeframe:'5',symbolInfo:catalog[0].metadata},
        visibleRange:{left:bars[600].time,right:bars[700].time},mode:'live',fetchSeries:async(symbol,timeframe,range)=>rows.filter(row=>(range.from==null||row.time>=range.from)&&(range.to==null||row.time<=range.to))},
        {onModel:model=>{if(accept(read(model)))deliver(model)},onError:error=>{failures.push(error.message);fail(error)}});
      const initial=read(await pending);await new Promise(resolve=>setTimeout(resolve,20));
      if(!subscriptions.has('1m'))throw Error('Minute data was not subscribed');
      pending=next(value=>value.Price===109);subscriptions.get('1m').bar({type:'bar',symbol:catalog[0].id,timeframe:'1m',bar:{...rows.at(-1),close:109,high:110,volume:2},observed_at:Date.now()});
      const update=read(await pending);await new Promise(resolve=>setTimeout(resolve,20));
      pending=next();subscriptions.get('1m').bar({type:'bar',symbol:catalog[0].id,timeframe:'1m',bar:{...rows.at(-1),close:109,high:110,volume:2},observed_at:Date.now()});
      const repeated=read(await pending);
      await new Promise(resolve=>setTimeout(resolve,20));
      pending=next(value=>value['Confirmed total']===initial['Confirmed total']+100);
      subscriptions.get('1m').bar({type:'bar',symbol:catalog[0].id,timeframe:'1m',bar:{...rows.at(-2),close:201,high:202,volume:2,closed:true},observed_at:Date.now()});
      const corrected=read(await pending);
      await new Promise(resolve=>setTimeout(resolve,20));
      Object.assign(rows.at(-1),{close:113,high:114,volume:3});
      pending=next(value=>value.Price===113);
      subscriptions.get('1m').bar({type:'bar',symbol:catalog[0].id,timeframe:'1m',bar:{...rows.at(-1),close:109,high:110,volume:2},observed_at:Date.now()});
      const fresherRest=read(await pending);
      return {initial,update,repeated,corrected,fresherRest,failures};
    }finally{session?.stop();engine.terminate()}
  `)
  assert.equal(result.initial.Price,101);assert.equal(result.update.Price,109)
  assert.equal(result.initial.Minutes,1);assert.equal(result.update.Minutes,1)
  assert.equal(result.initial.Count,result.update.Count);assert.deepEqual(result.repeated,result.update)
  assert.equal(result.corrected['Confirmed total'],result.initial['Confirmed total']+100)
  assert.equal(result.fresherRest.Price,113)
  assert.deepEqual(result.failures,[])
})

test('MA, EMA and RSI paint bounded windows on the real chart and follow panning',options,async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:30_000})
  t.after(async()=>{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()})
  assert.deepEqual(await mountWorkspace(page),[])
  const result=await page.evaluate(`
    const chart=workspace.active.chart;await chart.setMarket({bars:5000});await chart.historyComplete();await settle();
    const candles=renderer().drawingBars.slice(),handle=chart.addNativeIndicator('sma');handle.setInput('length',20);
    const ema=chart.addNativeIndicator('ema'),rsi=chart.addNativeIndicator('rsi');
    ema.setInputs({length:20,additionalLines:JSON.stringify([{id:'slow',length:200,color:'#f5a623'}])});
    const painted=()=>[handle,ema,rsi].map(handle=>renderer().readFeature('opentrading.indicatorPicking').geometry(handle.id).map(shape=>shape.points.filter(Boolean).length));
    const series=()=>chart.renderer.get('opentrading.exportSeries')??[];
    const points=()=>series().find(series=>series.title.endsWith('/ MA 20'))?.points??[];
    try{await waitFor(()=>points().some(point=>Number.isFinite(point.value)))}catch(error){throw Error(error.message+' '+JSON.stringify({series:chart.renderer.get('opentrading.exportSeries')?.map(series=>({title:series.title,count:series.points.length,tail:series.points.at(-1)})),errors,indicators:chart.indicators().map(item=>({id:item.id,type:item.nativeType}))}))}
    await settle();const initial=points().length,initialPainted=painted();
    const pine=chart.addIndicator(['//@version=6','indicator("Window count")','var int count=0','count+=1','plot(count,"Processed")'].join(String.fromCharCode(10)),{language:'pine'});
    await new Promise((resolve,reject)=>{pine.on('ready',resolve);pine.on('error',({error})=>reject(error))});
    const pinePoints=()=>series().find(series=>series.title.endsWith('/ Processed'))?.points??[];
    await waitFor(()=>pinePoints().length>0);const initialPine=pinePoints().length;
    chart.setVisibleRange({from:candles[1000].time,to:candles[1100].time});
    await waitFor(()=>points().some(point=>point.time===candles[1000].time&&Number.isFinite(point.value)));
    await waitFor(()=>pinePoints().some(point=>point.time===candles[1000].time));const historicalPine=pinePoints().length;
    await settle();const historical=points().length,oldest=points()[0].time,historicalPainted=painted();
    chart.setVisibleRange({from:candles[4900].time,to:candles[4999].time});
    try{await waitFor(()=>points().some(point=>point.time===candles[4999].time&&Number.isFinite(point.value)))}catch(error){throw Error(error.message+' '+JSON.stringify({range:chart.getVisibleRange(),series:series().map(item=>({title:item.title,count:item.points.length,first:item.points[0],last:item.points.at(-1)})),errors}))}
    await waitFor(()=>pinePoints().some(point=>point.time===candles[4999].time));
    await settle();const emaHeads=series().filter(series=>series.title.endsWith('/ EMA 20')||series.title.endsWith('/ EMA 200')).map(series=>series.points[0].time);
    return {total:candles.length,initial,historical,oldest,initialPine,historicalPine,beforeView:oldest<candles[1000].time,resumed:points().length,initialPainted,historicalPainted,resumedPainted:painted(),emaHeads,errors};
  `)
  assert.ok(result.total>=5000);assert.ok(result.initial<1200);assert.ok(result.historical<1200)
  assert.equal(result.beforeView,true);assert.ok(result.resumed<1200);assert.deepEqual(result.errors,[])
  assert.ok(result.initialPine<1200);assert.ok(result.historicalPine<1200)
  for(const state of [result.initialPainted,result.historicalPainted,result.resumedPainted]){
    assert.deepEqual(state.map(lines=>lines.length),[1,2,1]);assert.ok(state.every(lines=>lines.every(count=>count>2)),JSON.stringify(state))
  }
  assert.equal(result.emaHeads.length,2);assert.equal(result.emaHeads[0],result.emaHeads[1])
})
