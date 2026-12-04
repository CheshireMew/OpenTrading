import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
let session
after(async()=>{await session?.close()})
const browser={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER}

test('tick menu and keyboard retain simultaneous bars, repair live ID gaps and preserve keyed drawings, CSV and viewport',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    await page.viewport(1440,900)
    await page.evaluate(`window.realSubscribe=(await import('/src/modules/chartWorkspace/provider.ts')).OpenTradingProvider.prototype.subscribe;`)
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {OpenTradingProvider}=await import('/src/modules/chartWorkspace/provider.ts');
      const {sharedMarketStream}=await import('/src/modules/chartWorkspace/marketStream.ts');
      const {chartCsv}=await import('/src/modules/chartWorkspace/chartExport.ts');
      const {deserializeDrawing}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const {backendTimeframe}=await import('/src/modules/chartWorkspace/intervals.mjs');
      const channels=new Map();sharedMarketStream.subscribe=(symbol,tf,listener)=>{channels.set(symbol+'|'+tf,listener);return()=>channels.delete(symbol+'|'+tf)};
      OpenTradingProvider.prototype.subscribe=realSubscribe;
      setup.chart.resume();
      for(const symbol of [...catalog,...setup.symbols])if(symbol.market==='spot')symbol.metadata.tick_timeframes=['1T','10T','100T','1000T'];
      const stamp=Date.now()-4321,day=Math.floor(stamp/86400000)*86400000;let size=2004;
      const row=(first,count,step)=>{const prices=Array.from({length:count},(_,i)=>100+(first+i)%7);return {key:'tick:'+day+':'+first+':'+step,time:stamp,closeTime:stamp,open:prices[0],high:Math.max(...prices),low:Math.min(...prices),close:prices.at(-1),volume:count,closed:count===step,sessionStart:day,sessionEnd:day+86400000,firstTradeId:String(first),lastTradeId:String(first+count-1),tradeCount:count,buyVolume:count,sellVolume:0}};
      chartApi.tickBars=async query=>{
        queries.push({...query,ticks:true});const count=Number(query.timeframe.slice(0,-1)),bars=[];
        let through=query.through==null?size-1:Math.min(size-1,Number(query.through));if(query.boundary==='containing')through=Math.min(size-1,(Math.floor(through/count)+1)*count-1);
        for(let first=0;first<=through;first+=count){const bar=row(first,Math.min(count,through+1-first),count);if((query.before==null||BigInt(bar.lastTradeId)<BigInt(query.before))&&(query.end==null||bar.time<query.end))bars.push(bar)}
        const selected=bars.slice(-(query.limit??1000)).map(bar=>query.symbol===catalog[1].id?{...bar,open:bar.open*2,high:bar.high*2,low:bar.low*2,close:bar.close*2}:bar);return {symbol:catalog.find(symbol=>symbol.id===query.symbol),timeframe:query.timeframe,bars:selected,source:'fixture:individual-trades',observed_at:Date.now(),next_before:selected[0]?.firstTradeId==='0'?null:selected[0]?.firstTradeId,next_after:selected.at(-1)?.lastTradeId,history_exhausted:selected[0]?.firstTradeId==='0'};
      };
      const details=document.querySelector('.cw-periods details');details.open=true;details.dispatchEvent(new Event('toggle'));await settle();
      const option=[...details.querySelectorAll('.cw-period-row')].find(node=>node.firstElementChild.textContent.trim()==='1 笔');if(!option)throw Error('Tick menu missing');option.firstElementChild.click();
      await waitFor(()=>backendTimeframe(workspace.active.timeframe)==='1T');await workspace.active.chart.historyComplete();await settle();
      const chart=workspace.active.chart,initial=JSON.parse(JSON.stringify(renderer().drawingBars)),logical=chart.renderer.get('opentrading.priceTimeline');
      const points=[logical.pointAt(900,102),logical.pointAt(901,103)],line=chart.drawings.add('trendline',{anchors:points}),geometry=deserializeDrawing(line.serialize()).handlePoints(renderer().drawingProjector()).flat();
      const finest=renderer().drawingProjector().seriesInRange('auto',stamp,stamp,points[0],points[1]);
      const failures=[];chart.on('indicator:error',({error})=>failures.push(String(error.message??error)));
      const handle=chart.addIndicator(['//@version=6','indicator("Tick math")','plot(bar_index,"Index")','plot(close,"Close")','plot(request.security(syminfo.tickerid,"10T",close),"Higher")'].join(String.fromCharCode(10)),{language:'pine'});
      const series=()=>chart.renderer.get('opentrading.exportSeries').filter(row=>row.id.startsWith(handle.id+':'));
      await waitFor(()=>series().some(row=>row.title.endsWith('/ Index')&&row.points.length===1000)||failures.length);if(failures.length)throw Error(failures.join(';'));
      const initialIndex=series().find(row=>row.title.endsWith('/ Index')).points.at(-1).value,initialHigher=series().find(row=>row.title.endsWith('/ Higher')).points.at(-1).value;
      size++;channels.get(catalog[0].id+'|1T').bar({type:'bar',symbol:catalog[0].id,timeframe:'1T',bar:row(2004,1,1),live:true,observed_at:Date.now()});
      await waitFor(()=>renderer().drawingBars.length===1001);size=2011;
      channels.get(catalog[0].id+'|1T').bar({type:'bar',symbol:catalog[0].id,timeframe:'1T',bar:row(2010,1,1),live:true,observed_at:Date.now()});
      await waitFor(()=>renderer().drawingBars.at(-1)?.lastTradeId==='2010'&&renderer().drawingBars.length===1007);await settle();
      await waitFor(()=>series().find(row=>row.title.endsWith('/ Index'))?.points.at(-1)?.value===1006||failures.length);if(failures.length)throw Error(failures.join(';'));
      const repaired=JSON.parse(JSON.stringify(renderer().drawingBars)),csv=chartCsv(workspace.active),currentIndex=series().find(row=>row.title.endsWith('/ Index')).points.at(-1).value,currentHigher=series().find(row=>row.title.endsWith('/ Higher')).points.at(-1).value;
      handle.remove();await keyboardPeriod('100T');await waitFor(()=>backendTimeframe(workspace.active.timeframe)==='100T');await workspace.active.chart.historyComplete();await settle();
      const hundred=JSON.parse(JSON.stringify(renderer().drawingBars)),timeline=chart.renderer.get('opentrading.priceTimeline');timeline.restore({barSpacing:31,rightOffset:-3});await settle();
      const before={...chart.renderer.get('opentrading.priceTimeline').viewport},saved=setup.chart.snapshot();setup.chart.restore({state:JSON.parse(JSON.stringify(saved))});await workspace.active.chart.historyComplete();await settle();
      const after=chart.renderer.get('opentrading.priceTimeline').viewport;
      const lower=chart.addIndicator(['//@version=6','indicator("Lower ticks")','rows=request.security_lower_tf(syminfo.tickerid,"1T",close)','plot(array.size(rows),"Count")','plot(request.security("BINANCE:ETHUSDT",timeframe.period,close),"Other")'].join(String.fromCharCode(10)),{language:'pine'});
      const lowerSeries=()=>chart.renderer.get('opentrading.exportSeries').filter(series=>series.id.startsWith(lower.id+':'));
      await waitFor(()=>lowerSeries().some(series=>series.title.endsWith('/ Count')&&series.points.length===21)||failures.length);if(failures.length)throw Error(failures.join(';'));
      const lowerCount=lowerSeries().find(series=>series.title.endsWith('/ Count')).points.map(point=>point.value),otherPrice=lowerSeries().find(series=>series.title.endsWith('/ Other')).points.at(-1).value;lower.remove();
      const currentTimeline=chart.renderer.get('opentrading.priceTimeline'),mapped=points.map(point=>currentTimeline.pointLogical(point)),zoomAnchors=[currentTimeline.pointAt(19,101),currentTimeline.pointAt(20,105)];
      const magnify=()=>renderer().drawingProjector().seriesInRange('auto',stamp,stamp,zoomAnchors[0],zoomAnchors[1]);
      await waitFor(()=>magnify()?.state==='ready');const magnifier=magnify();
      const fixed=chart.drawings.add('fixedrangevp',{anchors:zoomAnchors}),profile=deserializeDrawing(fixed.serialize()).layout(renderer().drawingProjector())?.profile;
      const fixedVolume=profile?.rows.reduce((sum,row)=>sum+row.up+row.down,0);
      setup.chart.comparisons.add(catalog[1].id,'price');await waitFor(()=>setup.chart.comparisons.activeItems.value[0]?.status==='ready');
      const comparisonHandle=chart.indicators().find(handle=>handle.nativeType==='opentrading-comparison'),comparison=chart.renderer.get('opentrading.exportSeries').find(series=>series.id.startsWith(comparisonHandle.id+':'));
      comparisonHandle.remove();
      const patternAvailable=setup.patternsController.available.value,replayDisabled=[...document.querySelectorAll('button')].find(button=>button.title.includes('逐笔周期不支持回放'))?.disabled;
      chart.renderer.applyConfig({chartTypes:{range:{rangeTicks:200}}});workspace.active.setPriceStyle('range');await settle();
      const range={status:renderer().priceChartStatus,bars:renderer().drawingBars.length,headers:chartCsv(workspace.active).split(String.fromCharCode(13,10))[0].split(',')};
      return {initial,initialIndex,currentIndex,initialHigher,currentHigher,lowerCount,otherPrice,repaired,csv,geometry,anchors:line.serialize().anchors,hundred,before,after,finest,mapped,magnifier,fixedVolume,range,comparison,patternAvailable,replayDisabled,timeframe:workspace.active.timeframe,requests:queries.filter(q=>q.ticks),errors,failures};
    `)
    assert.equal(result.initial.length,1000);assert.equal(new Set(result.initial.map(bar=>bar.time)).size,1);assert.equal(new Set(result.initial.map(bar=>bar.key)).size,1000)
    assert.equal(result.initialIndex,999);assert.equal(result.currentIndex,1006);assert.equal(result.geometry.length,4);assert.ok(result.geometry.every(Number.isFinite));assert.ok(Math.abs(result.geometry[2]-result.geometry[0])>5)
    assert.notEqual(result.anchors[0].barKey,result.anchors[1].barKey);assert.equal(result.anchors[0].time,result.anchors[1].time)
    assert.equal(result.repaired.length,1007);assert.equal(new Set(result.repaired.map(bar=>bar.key)).size,1007);assert.equal(result.repaired.at(-1).lastTradeId,'2010')
    assert.ok(result.csv.includes('first_trade_id,last_trade_id,trade_count,buy_volume,sell_volume,last_trade_time_utc'));assert.equal(result.csv.split('\r\n').length,1008)
    assert.equal(result.hundred.length,21);assert.equal(result.hundred.at(-1).tradeCount,11);assert.equal(result.hundred.at(-1).closed,false);assert.equal(result.timeframe,'100T');assert.deepEqual(result.after,result.before)
    assert.equal(result.finest.reason,'none-lower');assert.ok(Math.abs(result.mapped[1]-result.mapped[0]-.01)<1e-10)
    assert.equal(result.magnifier.timeframe,'10T');assert.equal(result.magnifier.bars.length,12);assert.equal(new Set(result.magnifier.bars.map(bar=>bar.key)).size,12)
    assert.ok(Math.abs(result.fixedVolume-111)<1e-8);assert.equal(result.range.status.error,undefined);assert.equal(result.range.status.sourceCount,21);assert.ok(result.range.bars>0)
    assert.equal(result.comparison.points.length,21);assert.ok(result.comparison.points.every(point=>point.value===202));assert.equal(result.patternAvailable,false);assert.equal(result.replayDisabled,true)
    assert.equal(result.range.headers.filter(name=>name==='bar_key').length,1)
    assert.equal(result.initialHigher,104);assert.equal(result.currentHigher,101);assert.deepEqual(result.lowerCount,[...Array(20).fill(100),11]);assert.equal(result.otherPrice,202)
    assert.deepEqual(result.errors,[]);assert.deepEqual(result.failures,[])
  }finally{await page.close()}
})

test('a minute chart requests ordered tick intrabars in its real worker and cancels pending history and subscriptions on removal',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts');
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {sharedMarketStream}=await import('/src/modules/chartWorkspace/marketStream.ts');
      const subscriptions=new Set();sharedMarketStream.subscribe=(symbol,tf,listener)=>{const key={symbol,tf,listener};subscriptions.add(key);return()=>subscriptions.delete(key)};
      const info=catalog[0],start=Math.floor((Date.now()-600000)/86400000)*86400000;
      const bars=[100,110,120].map((price,index)=>({time:start+index*60000,closeTime:start+(index+1)*60000,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true}));
      const ticks=Array.from({length:5},(_,index)=>({key:'tick:'+start+':'+index+':1',time:start+index*30000,closeTime:start+index*30000,open:100+index,high:100+index,low:100+index,close:100+index,volume:1,closed:true,sessionStart:start,sessionEnd:start+86400000,firstTradeId:String(index),lastTradeId:String(index),tradeCount:1,buyVolume:1,sellVolume:0}));
      chartApi.tickBars=async(query,signal)=>{if(signal.aborted)throw signal.reason;return {symbol:info,timeframe:query.timeframe,bars:ticks,source:'fixture',observed_at:Date.now(),history_exhausted:true}};
      const engine=new OpenTradingPineEngine(()=>[info]),prepared=await engine.prepare(['//@version=6','indicator("Minute intrabars")','rows=request.security_lower_tf(syminfo.tickerid,"1T",close)','plot(array.size(rows),"Count")','plot(array.sum(rows),"Sum")'].join(String.fromCharCode(10)),'minute-ticks');
      const request={prepared,bars,market:{symbol:'opentrading:'+info.id,timeframe:'1m',symbolInfo:{ticker:info.symbol,currency:'USDT',timezone:'Etc/UTC',session:'24x7'}},mode:'static',fetchSeries:async()=>[]};
      let execution,model;
      try{
        const output=await new Promise((resolve,reject)=>{execution=engine.execute(request,{onModel:value=>{model=value},onDone:()=>resolve(model),onError:reject})});
        const values=title=>output.series.find(series=>series.title===title).points.map(point=>point.value),counts=values('Count'),sums=values('Sum');execution.stop();
        let started=false,aborted=false,late=0;
        chartApi.tickBars=(query,signal)=>new Promise((resolve,reject)=>{started=true;if(signal.aborted){aborted=true;reject(signal.reason)}else signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason)},{once:true})});
        execution=engine.execute(request,{onModel:()=>late++,onError:()=>late++});await waitFor(()=>started);execution.stop();await waitFor(()=>aborted);await settle();
        return {counts,sums,aborted,late,subscriptions:subscriptions.size,errors};
      }finally{execution?.stop();engine.terminate()}
    `)
    assert.deepEqual(result.counts,[2,2,1]);assert.deepEqual(result.sums,[201,205,104]);assert.equal(result.aborted,true);assert.equal(result.late,0);assert.equal(result.subscriptions,0);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
