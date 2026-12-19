import test from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
const options={timeout:40_000,skip:!process.env.OPENTRADING_TEST_BROWSER}

test('hourly TSMOM warms every reference before the viewport and fetches only missing minutes on zoom', {...options,timeout:75_000},async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:60_000})
  t.after(async()=>{await page.close();await browser.close()})
  const symbol={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',
    currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:['1m','1h'],metadata:{mintick:.01,pricescale:100,minmove:1,pointvalue:1}}
  const hour=3600000,end=Date.UTC(2025,8,1),minute=60000
  const pages=[]
  const respond=compact=>req=>{
    const query=new URL(req.url,'http://localhost').searchParams
    const from=Number(query.get('start')),to=Number(query.get('end'))+(compact?0:1)
    assert.equal(query.get('symbol'),symbol.id)
    assert.ok(from<to&&to<=end+hour&&(to-from)/minute<=(compact?20000:1000))
    pages.push([from,to])
    const rows=Array.from({length:(to-from)/minute},(_,i)=>{
      const time=from+i*minute,price=time<end-24*hour?100:110
      return [time,price,price+1,price-1,price,1]
    })
    return compact?{symbol,rows}:{symbol,timeframe:'1m',source:'binance',
      bars:rows.map(([time,open,high,low,close,volume])=>({time,open,high,low,close,volume,closeTime:time+minute,closed:true}))}
  }
  browser.respond('/api/v1/chart-workspace/minute-history',respond(true))
  browser.respond('/api/v1/chart-workspace/bars',respond(false))
  const values=await page.evaluate(`
    const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts')
    const {sharedMarketStream}=await import('/src/modules/chartWorkspace/marketStream.ts')
    const {TIME_SERIES_MOMENTUM_SOURCE:source}=await import('/src/modules/chartData/timeSeriesMomentum.mjs')
    const {symbol,end,hour}=input,engine=new OpenTradingPineEngine(()=>[symbol])
    sharedMarketStream.subscribe=()=>()=>{}
    const bars=Array.from({length:31000},(_,i)=>{
      const time=end-(31000-i)*hour,price=time<end-24*hour?100:110
      return {time,closeTime:time+hour,open:price,high:price+1,low:price-1,close:price,volume:60,closed:i<30999}
    })
    const range=n=>({left:bars.at(-n).time,right:end})
    const prepared=await engine.prepare(source,'hourly-tsmom')
    let session,ready,fail
    const next=action=>new Promise((resolve,reject)=>{ready=resolve;fail=reject;action()})
    const read=(model,n)=>({first:model.series.map(s=>s.points.find(p=>p.time===range(n).left)?.value),ema:model.series[3].points.at(-1).value,
      panel:model.tables[0]?.cells[0][0]?.text,signals:model.labels.map(l=>l.text),stops:model.lines.length})
    try{
      const initial=await next(()=>{session=engine.execute({prepared,bars,inputs:{},mode:'static',
        market:{symbol:'opentrading:'+symbol.id,timeframe:'60',symbolInfo:symbol.metadata},visibleRange:range(193),
        fetchSeries:async()=>{throw Error('Unexpected unbounded minute fetch')}},
        {onModel:model=>ready(model),onError:error=>fail(error)})})
      // Finishing a primary backfill must not drop the separate minute cache.
      session.notifyBars('complete')
      const wider=await next(()=>session.setVisibleRange(range(1980)))
      bars.at(-1).volume++
      const tick=await next(()=>session.notifyBars('update'))
      const values=[read(initial,193),read(wider,1980),read(tick,1980)]
      bars.at(-1).closed=true
      bars.push({...bars.at(-1),time:end,closeTime:end+hour,closed:false})
      const rollover=await next(()=>session.notifyBars('update'))
      return [...values,read(rollover,1980)]
    }finally{session?.stop();engine.terminate()}
  `,{symbol,end,hour})
  for(const [i,value] of values.entries()){
    assert.deepEqual(value.first,[100,100,100,100])
    const hours=i===3?25:24
    assert.ok(Math.abs(value.ema-(110-10*(59/61)**(hours/4)))<1e-7,String(value.ema))
    assert.match(value.panel,/动量偏多.*持多/)
    assert.match(value.signals.join(' '),/开多/)
    assert.equal(value.stops,1)
  }
  const received=pages.reduce((count,[from,to])=>count+(to-from)/minute,0)
  assert.ok(pages.length<=26&&received<=(200*24+128+1980+1)*60+6,JSON.stringify(pages))
})

test('hourly TSMOM paints a distant interval and retains the latest candles on the return trip',{...options,timeout:75000},async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:60000})
  t.after(async()=>{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()})
  assert.deepEqual(await mountWorkspace(page),[])
  const result=await page.evaluate(`
    const {chartApi}=await import('/src/modules/chartWorkspace/api.ts')
    const {sharedMarketStream}=await import('/src/modules/chartWorkspace/marketStream.ts')
    const {TIME_SERIES_MOMENTUM_SOURCE:source}=await import('/src/modules/chartData/timeSeriesMomentum.mjs')
    sharedMarketStream.subscribe=()=>()=>{}
    const chart=workspace.active.chart,hour=3600000,minute=60000,end=Math.floor(Date.now()/hour)*hour
    // Step the price 15 days before the middle of each test viewport.
    const candle=(time,step)=>{
      const age=(end-time)/hour
      const p=age>3600+60+360?100:age>60+360?105:110
      return {time,closeTime:time+step,open:p,high:p+1,low:p-1,close:p,volume:1,closed:true}
    }
    let pages=0
    const read=(start,end)=>({symbol:catalog[0],timeframe:'1m',bars:Array.from({length:(end-start)/minute},(_,i)=>candle(start+i*minute,minute))})
    chartApi.minuteHistory=async q=>{pages++;return read(q.start,q.end)}
    chartApi.bars=async q=>{
      if(q.timeframe==='1m')return read(q.start,q.end+1)
      if(q.timeframe!=='1h')throw Error('Unexpected timeframe '+q.timeframe)
      const last=Math.min(end-hour,Math.floor((q.end??Date.now())/hour)*hour)
      const first=q.start??last-(q.limit-1)*hour
      return {symbol:catalog[0],timeframe:'1h',bars:Array.from({length:Math.min(q.limit,1+(last-first)/hour)},(_,i)=>candle(first+i*hour,hour))}
    }
    // Use the workspace provider. Vela's inline data feed simulates additional
    // random ticks, so an array index relative to its tail is not a fixed time.
    await chart.setMarket({timeframe:'60',bars:12000,data:undefined});await chart.historyComplete()
    const target=back=>end-(back+1)*hour
    const pan=async back=>{chart.setVisibleRange({from:target(back+119),to:target(back)});await settle()}
    await pan(0)
    const handle=chart.addIndicator(source,{language:'pine'})
    const series=()=>chart.renderer.get('opentrading.exportSeries').filter(s=>s.id.startsWith(handle.id+':'))
    const values=back=>series().map(s=>s.points.find(p=>p.time===target(back))?.value)
    const painted=()=>renderer().readFeature('opentrading.indicatorPicking').geometry(handle.id).map(shape=>{
      const line=shape.points.filter(Boolean)
      return {count:line.length,step:line.findIndex(p=>p.y<line[0].y)}
    })
    const waitForLines=async back=>{
      const deadline=performance.now()+25000
      while(!(painted()[2]?.count>=115)){
        if(performance.now()>deadline||errors.length)throw Error(JSON.stringify({back,lines:painted(),values:values(back),errors,pages}))
        await new Promise(resolve=>setTimeout(resolve,50))
      }
      await settle()
    }
    handle.on('error',({error})=>errors.push(error.message))
    await waitForLines(0)
    const initial=painted(),latest=values(0)
    await pan(3600)
    await waitForLines(3600)
    const historical=painted(),previous=values(3600),retained=values(0),before=pages
    await pan(3576)
    const nearby=values(3576)
    await pan(0);await new Promise(resolve=>setTimeout(resolve,250));await settle()
    return {initial,latest,historical,previous,nearby,retained,resumed:painted(),returned:values(0),reads:pages-before,errors}
  `)
  assert.deepEqual(result.errors,[])
  assert.deepEqual(result.previous.slice(0,3),[105,100,100],JSON.stringify(result))
  assert.deepEqual(result.nearby.slice(0,3),[105,100,100])
  assert.deepEqual(result.latest.slice(0,3),[110,105,105])
  assert.deepEqual(result.retained,result.latest)
  assert.deepEqual(result.returned,result.latest)
  assert.equal(result.reads,0)
  for(const painted of [result.initial,result.historical,result.resumed]){
    assert.equal(painted.length,4)
    assert.ok(painted.every(line=>line.count>=115),JSON.stringify(painted))
    assert.ok(Math.abs(painted[0].step-60)<=3,JSON.stringify(painted))
  }
})

test('TSMOM replay excludes future minutes when advancing and rewinding inside the same hourly candle',options,async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:30000})
  t.after(async()=>{await page.close();await browser.close()})
  const symbol={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',
    currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:['1m','1h'],metadata:{mintick:.01,pricescale:100,minmove:1,pointvalue:1}}
  const last=Date.UTC(2025,7,1),minute=60000,ends=[]
  browser.respond('/api/v1/chart-workspace/minute-history',req=>{
    const query=new URL(req.url,'http://localhost').searchParams
    const from=Number(query.get('start')),to=Number(query.get('end'))
    ends.push(to)
    return {symbol,rows:Array.from({length:(to-from)/minute},(_,i)=>{
      const time=from+i*minute,price=time<last?100:110
      return [time,price,price+1,price-1,price,1]
    })}
  })
  const values=await page.evaluate(`
    const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts')
    const {sharedMarketStream}=await import('/src/modules/chartWorkspace/marketStream.ts')
    const {TIME_SERIES_MOMENTUM_SOURCE:source}=await import('/src/modules/chartData/timeSeriesMomentum.mjs')
    const {symbol,last,minute}=input,hour=minute*60
    let clock=last+15.5*minute,model,session,error
    const engine=new OpenTradingPineEngine(()=>[symbol],()=>clock)
    sharedMarketStream.subscribe=()=>{throw Error('Replay subscribed to live minutes')}
    const bars=Array.from({length:100},(_,i)=>({
      time:last+(i-99)*hour,closeTime:last+(i-98)*hour,open:100,high:111,low:99,close:i===99?110:100,volume:1,closed:i!==99
    }))
    const prepared=await engine.prepare(source,'replay-momentum')
    const read=async()=>{
      await engine.settled()
      if(error)throw error
      return model.series[3].points.at(-1).value
    }
    try{
      const visibleRange={left:bars[0].time,right:last}
      session=engine.execute({prepared,bars,inputs:{},mode:'static',visibleRange,
        market:{symbol:'replay1:'+symbol.id,timeframe:'60',symbolInfo:symbol.metadata},
        fetchSeries:async()=>{throw Error('Unexpected live series')}},
        {onModel:m=>model=m,onError:e=>error=e})
      const values=[await read()]
      for(const n of [42,6,20]){
        clock=last+(n+.5)*minute
        session.notifyBars('update')
        values.push(await read())
      }
      session.setVisibleRange(visibleRange)
      values.push(await read())
      return values
    }finally{session?.stop();engine.terminate()}
  `,{symbol,last,minute})
  assert.ok(ends.length>0&&Math.max(...ends)===last+42*minute)
  for(const [i,n] of [15,42,6,20,20].entries()){
    assert.ok(Math.abs(values[i]-(110-10*(59/61)**(n/240)))<1e-7,JSON.stringify(values))
  }
})

test('TSMOM browser alert worker warms on compact pages and a partial chart page can be repaired immediately',options,async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:30000})
  t.after(async()=>{await page.close();await browser.close()})
  const symbol={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',
    currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:['1m','1h'],metadata:{mintick:.01,pricescale:100,minmove:1,pointvalue:1}}
  const hour=3600000,minute=60000,end=Date.UTC(2025,7,1)
  let partial=0
  const pages=[]
  browser.respond('/api/v1/chart-workspace/minute-history',req=>{
    const q=new URL(req.url,'http://localhost').searchParams
    const from=Number(q.get('start')),to=Number(q.get('end'))
    assert.ok(to<=end+hour&&from<to&&to-from<=20000*minute)
    const rows=Array.from({length:(to-from)/minute},(_,i)=>{
      const time=from+i*minute,price=time<end-5*hour?100:105
      return [time,price,price+1,price-1,price,1]
    })
    if(rows.length===2){if(++partial===1)rows.pop()}else pages.push(rows.length)
    return {symbol,rows}
  })
  browser.respond('/api/v1/chart-workspace/replay/bars',req=>{
    const q=new URL(req.url,'http://localhost').searchParams,first=Number(q.get('start'))
    return {symbol,timeframe:'1h',bars:Array.from({length:(Number(q.get('end'))-first)/hour},(_,i)=>({
      time:first+i*hour,closeTime:first+(i+1)*hour,open:105,high:106,low:104,close:105,volume:1,closed:true}))}
  })
  const result=await page.evaluate(`
    const {historyApi}=await import('/src/modules/chartData/history.ts')
    const {computeBrowserTechnical}=await import('/src/modules/chartData/browserTechnical.ts')
    const {TIME_SERIES_MOMENTUM_SOURCE:source}=await import('/src/modules/chartData/timeSeriesMomentum.mjs')
    const {symbol,end,hour,minute}=input
    const sizes=[]
    for(let i=0;i<3;i++)sizes.push((await historyApi.minuteHistory({symbol:symbol.id,start:end-2*minute,end})).bars.length)
    const spec={version:1,kind:'pine',timeframe:'1h',source,seed_start:end-4*hour}
    const outcome=await computeBrowserTechnical(symbol.id,spec,{after:end-hour,end})
    const next=await computeBrowserTechnical(symbol.id,outcome.spec,{after:end,end:end+hour})
    return {sizes,alerts:outcome.alerts,next:next.alerts,seed:next.spec.seed_start}
  `,{symbol,end,hour,minute})
  assert.deepEqual(result.sizes,[1,2,2])
  assert.equal(partial,2)
  assert.equal(pages.length,16)
  assert.equal(pages.at(-1),120)
  assert.equal(result.seed,end-hour)
  assert.deepEqual(result.next,[])
  assert.deepEqual(result.alerts.map(a=>[a.time,a.title,a.message]),[[end,'开多','BTCUSDT 动量开多']])
})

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
      const sizes=[],anchors=[];let last;
      for(let n=0;n<8;n++){
        rows.at(-1).closed=true;
        for(let j=0;j<1000;j++)rows.push(make(rows.length));
        rows.at(-1).closed=false;
        last=await next(()=>{session.setVisibleRange(latest());session.notifyBars('update')});
        sizes.push(last.series[0].points.length);
        anchors.push(last.anchorTime===last.series[0].points[0].time);
      }
      const wider=await next(()=>session.setVisibleRange(range(rows.length-900,rows.length-1)));
      await next(()=>session.setVisibleRange(past));
      rows[1150]={...rows[1150],close:1250.75};
      const editedInPlace=mid(await next(()=>session.notifyBars('complete')));
      rows.at(-1).closed=true;
      for(let j=0;j<250;j++)rows.push(make(rows.length));
      rows.at(-1).closed=false;
      const resumed=await next(()=>{session.notifyBars('update');session.setVisibleRange(latest())});
      return {before,corrected,sizes,anchors,last:last.series[0].points.at(-1).value,count:last.series[1].points.at(-1).value,
        extended:wider.series[0].points.some(p=>p.time===rows[12100].time),after:wider.series[1].points.at(-1).value,
        editedInPlace,resumed:resumed.series[1].points.at(-1).value};
    }finally{session?.stop();engine.terminate()}
  `)
  assert.deepEqual(result,{before:1251,corrected:1250.5,sizes:Array(8).fill(600),anchors:Array(8).fill(true),last:13100,count:8600,extended:true,after:8600,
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

test('switching periods keeps all four EMA lines on their candles when earlier history arrives',options,async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:30_000})
  t.after(async()=>{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()})
  assert.deepEqual(await mountWorkspace(page),[])
  const result=await page.evaluate(`
    const {OpenTradingProvider}=await import('/src/modules/chartWorkspace/provider.ts')
    const chart=workspace.active.chart,view=renderer(),pending=[]
    // Delay just the pre-chart warm-up. The visible candles all close at 101.
    const read=OpenTradingProvider.prototype.getBars
    OpenTradingProvider.prototype.getBars=function(symbol,tf,range){
      if(range.to==null||range.to!==view.drawingBars[0]?.time-1)return read.call(this,symbol,tf,range)
      const step=Number(tf)*60000
      return new Promise(resolve=>pending.push({tf,finish:()=>resolve(Array.from({length:range.limit},(_,i)=>{
        const time=range.to+1-(range.limit-i)*step
        return {time,closeTime:time+step,open:82000,high:82001,low:81999,close:82000,volume:1,closed:true}
      }))}))
    }
    const ema=chart.addNativeIndicator('ema')
    ema.setInputs({length:20,additionalLines:JSON.stringify([50,100,200].map(length=>({length})))})
    await waitFor(()=>pending.length===1)
    const old=pending.shift(),checks=[]
    for(const tf of ['5','60','5']){
      await setup.chart.setPeriod(tf);await chart.historyComplete()
      await waitFor(()=>pending.some(p=>p.tf===tf))
      const model=()=>view.scene.indicators.get(ema.id)
      const bars=view.drawingBars
      pending.shift().finish()
      await waitFor(()=>model()?.series[0]?.points[0].time<bars[0].time)
      if(!checks.length)old.finish()
      await settle()
      const offset=view.scene.offsetOf(ema.id)
      const lines=model().series.map((s,index)=>{
        const points=s.points,tail=points[bars.length-1-offset]
        const length=[20,50,100,200][index]
        const expected=101+(82000-101)*((length-1)/(length+1))**bars.length
        return {aligned:bars.every((bar,i)=>points[i-offset]?.time===bar.time),displayed:tail?.value,expected}
      })
      checks.push({tf:workspace.active.timeframe,offset,lines})
    }
    return {checks,errors}
  `)
  assert.deepEqual(result.errors,[])
  assert.deepEqual(result.checks.map(c=>c.tf),['5','60','5'])
  for(const {offset,lines} of result.checks){
    assert.equal(lines.length,4)
    for(const line of lines){
      assert.ok(line.aligned,JSON.stringify({offset,line}))
      assert.ok(Math.abs(line.displayed-line.expected)<1e-7,JSON.stringify(line))
    }
  }
})

test('native EMA follows the displayed candles through history and price style changes',options,async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:30000})
  t.after(async()=>{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()})
  assert.deepEqual(await mountWorkspace(page),[])
  const result=await page.evaluate(`
    const cell=workspace.active,chart=cell.chart,view=renderer()
    await chart.setMarket({bars:5000});await chart.historyComplete();await settle()
    const ema=chart.addNativeIndicator('ema')
    ema.setInputs({length:20,additionalLines:JSON.stringify([50,100,200].map(length=>({length})))})
    const samples=[]
    for(const [start,style,value] of [[3000,'candles',101],[3000,'heikinashi',100.5],
      [4800,'heikinashi',100.5],[3000,'candles',101],[4800,'candles',101]]){
      cell.setPriceStyle(style)
      const bars=view.drawingBars
      chart.setVisibleRange({from:bars[start].time,to:bars[start+99].time})
      const lines=()=>view.scene.indicators.get(ema.id)?.series
      const at=(s,i)=>s.points[i-view.scene.offsetOf(ema.id)]
      await waitFor(()=>lines()?.length===4&&lines().every(s=>at(s,start)?.time===bars[start].time))
      await settle()
      const matched=lines().every(s=>bars.slice(start,start+100).every((bar,i)=>{
        const point=at(s,start+i)
        return point?.time===bar.time&&Math.abs(point.value-value)<1e-7&&bar.close===value
      }))
      samples.push({style,start,matched,values:lines().map(s=>at(s,start)?.value)})
    }
    return {samples,errors}
  `)
  assert.deepEqual(result.errors,[])
  for(const sample of result.samples)assert.ok(sample.matched,JSON.stringify(sample))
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
