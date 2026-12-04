import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
let session
after(async()=>{await session?.close()})
const browser={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER}

test('the footprint menu paints real cells, preserves OHLC, persists settings and exports rows with a separate statistics pane',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    await page.viewport(1440,1000);assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {chartCsv}=await import('/src/modules/chartWorkspace/chartExport.ts');
      const {footprintIdentity}=await import('/src/modules/chartWorkspace/footprint.mjs');
      const {FOOTPRINT_STATS}=await import('/src/modules/chartWorkspace/footprintChart.ts');
      const cell=workspace.active,chart=cell.chart,start=Math.floor((Date.now()-86400000)/86400000)*86400000+12*3600000;
      const source=Array.from({length:3},(_,index)=>({time:start+index*3600000,closeTime:start+(index+1)*3600000,open:100,high:104,low:100,close:103,volume:60,closed:true}));
      await chart.setMarket({data:source});await chart.historyComplete();setup.chart.resume();await settle();
      chartApi.bars=async query=>{queries.push(query);if(query.timeframe!=='1m')throw Error('Unexpected footprint source '+query.timeframe);const first=query.start??start,end=query.end??start+3*3600000,bars=[];for(let time=Math.ceil(first/60000)*60000;time<=end&&bars.length<(query.limit??1000);time+=60000)bars.push({time,closeTime:time+60000,open:100,high:104,low:100,close:103,volume:1,closed:true});return {symbol:catalog[0],timeframe:'1m',bars,source:'fixture'}};
      document.querySelector('.vela-widget-style').click();await settle();const menu=document.body.textContent.includes('成交量足迹');document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      chart.renderer.applyConfig({chartTypes:{footprint:{rowSize:'manual',ticksPerRow:100}}});cell.setPriceStyle('footprint');
      const timeline=chart.renderer.get('opentrading.priceTimeline');timeline.restore({barSpacing:110,rightOffset:2});
      await waitFor(()=>renderer().footprintData?.footprints.size===3&&!renderer().footprintData.status.loading||renderer().footprintData?.status.error);if(renderer().footprintData.status.error)throw Error(renderer().footprintData.status.error);await settle();
      const first=renderer().footprintData.footprints.get(footprintIdentity(source[0])),initial={total:first.total,buy:first.buyVolume,sell:first.sellVolume,delta:first.delta,rows:first.rows,poc:first.poc,complete:first.complete};
      const layer=renderer().extLayers.find(layer=>layer.def.id==='footprint'),coords=renderer().coords,pane=renderer().scene.panes.get('price'),x=coords.logicalToX(1)+20,y=coords.priceToY(101.5,pane.scale,pane.bounds),pixel=layer.canvas.getContext('2d').getImageData(Math.round(x*coords.dpr),Math.round(y*coords.dpr),1,1).data[3];
      chart.renderer.applyConfig({chartTypes:{footprint:{rowSize:'manual',ticksPerRow:100,summary:'table',tableMetrics:'extended'}}});
      await waitFor(()=>chart.indicators().some(handle=>handle.nativeType===FOOTPRINT_STATS)&&renderer().footprintData?.footprints.get(footprintIdentity(source[2]))?.cvd===900&&!renderer().footprintData.status.loading);await settle();
      const footprint=renderer().footprintData.footprints.get(footprintIdentity(source[2])),statistics=chart.indicators().find(handle=>handle.nativeType===FOOTPRINT_STATS),paneCount=[...renderer().scene.panes.values()].length,csv=chartCsv(cell),snapshot=setup.chart.snapshot(),settings=chart.renderer.getConfig().chartTypes.footprint;
      const statModel=renderer().scene.indicators.get(statistics.id),statPane=renderer().scene.panes.get(statModel.paneId),statLayer=renderer().extLayers.find(layer=>layer.def.id===FOOTPRINT_STATS),statContext=statLayer.canvas.getContext('2d'),statInside=statContext.getImageData(5,Math.round((statPane.bounds.top+10)*coords.dpr),1,1).data[3],statOutside=statContext.getImageData(5,5,1,1).data[3];
      const note=document.querySelector('.cw-footprint-note').textContent;
      await chart.setMarket({data:source.map(bar=>({...bar}))});await chart.historyComplete();
      await waitFor(()=>renderer().footprintData?.footprints.get(footprintIdentity(source[2]))?.cvd===900&&!renderer().footprintData.status.loading);await settle();
      const retained=chart.indicators().find(handle=>handle.nativeType===FOOTPRINT_STATS)?.id===statistics.id;
      cell.setPriceStyle('candles');await settle();const removed=!chart.indicators().some(handle=>handle.nativeType===FOOTPRINT_STATS);
      return {menu,initial,pixel,candleCount:renderer().drawingBars.length,ohlc:renderer().drawingBars,source,statistics:!!statistics,paneCount,statInside,statOutside,cvd:footprint.cvd,sessionComplete:footprint.sessionComplete,csv,settings,saved:JSON.stringify(snapshot).includes('"summary":"table"'),retained,removed,note,errors};
    `)
    assert.equal(result.menu,true);assert.equal(result.initial.total,60);assert.equal(result.initial.buy,60);assert.equal(result.initial.sell,0);assert.equal(result.initial.delta,60);assert.equal(result.initial.rows.length,5);assert.equal(result.initial.complete,true);assert.ok(result.pixel>0)
    assert.equal(result.candleCount,3);assert.deepEqual(result.ohlc,result.source);assert.equal(result.statistics,true);assert.ok(result.paneCount>=2);assert.ok(result.statInside>0);assert.equal(result.statOutside,0);assert.equal(result.cvd,900);assert.equal(result.sessionComplete,true);assert.equal(result.retained,true);assert.equal(result.removed,true)
    assert.ok(result.csv.includes('footprint_row_price'));assert.ok(result.csv.includes('footprint_session_cvd'));assert.equal(result.csv.split('\r\n').length,16);assert.equal(result.settings.summary,'table');assert.equal(result.settings.ticksPerRow,100);assert.equal(result.saved,true);assert.ok(result.note.includes('估算'));assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('native footprints continue by actual trade IDs, preserve partial coverage and cancel an outstanding request when leaving the style',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');const {sharedMarketStream}=await import('/src/modules/chartWorkspace/marketStream.ts');
      const {footprintIdentity}=await import('/src/modules/chartWorkspace/footprint.mjs');
      const subscriptions=new Set();sharedMarketStream.subscribe=(symbol,tf,listener)=>{const entry={symbol,tf,listener};subscriptions.add(entry);return()=>subscriptions.delete(entry)};
      const cell=workspace.active,chart=cell.chart,start=Math.floor((Date.now()-86400000)/86400000)*86400000+12*3600000;
      let count=25;const trades=()=>Array.from({length:count},(_,id)=>({id,time:start+Math.floor(id/10)*3600000+1000,price:100+id%5,quantity:id%3+1,buy:id%2===0}));
      const bars=()=>Array.from({length:Math.ceil(count/10)},(_,index)=>{const rows=trades().filter(row=>Math.floor(row.id/10)===index);return {time:start+index*3600000,closeTime:start+(index+1)*3600000,open:rows[0].price,high:Math.max(...rows.map(row=>row.price)),low:Math.min(...rows.map(row=>row.price)),close:rows.at(-1).price,volume:rows.reduce((sum,row)=>sum+row.quantity,0),closed:rows.length===10}});
      await chart.setMarket({data:bars()});await chart.historyComplete();setup.chart.resume();await settle();const requests=[];
      chartApi.footprints=async(body,signal)=>{requests.push(body);if(signal.aborted)throw signal.reason;return {symbol:catalog[0],source:'binance:aggressor',observed_at:Date.now(),sessions:[],footprints:body.windows.map(window=>{const rows=trades().filter(row=>row.time>=window.time&&row.time<window.closeTime&&(window.after==null||BigInt(row.id)>BigInt(window.after))),levels=new Map();let buy=0,sell=0,delta=0,min=0,max=0;for(const row of rows){const level=levels.get(row.price)??{price:row.price,buyVolume:0,sellVolume:0,tradeCount:0};level[row.buy?'buyVolume':'sellVolume']+=row.quantity;level.tradeCount++;levels.set(row.price,level);if(row.buy)buy+=row.quantity;else sell+=row.quantity;delta+=row.buy?row.quantity:-row.quantity;min=Math.min(min,delta);max=Math.max(max,delta)}return {...window,rowSize:1,rows:[...levels.values()],firstTradeId:rows.length?String(rows[0].id):null,lastTradeId:rows.length?String(rows.at(-1).id):window.after,tradeCount:rows.length,buyVolume:buy,sellVolume:sell,minDelta:min,maxDelta:max,complete:window.time!==start}})}};
      chart.renderer.applyConfig({chartTypes:{footprint:{calculation:'ticks',rowSize:'manual',ticksPerRow:100}}});cell.setPriceStyle('footprint');
      await waitFor(()=>renderer().footprintData?.footprints.size===3&&!renderer().footprintData.status.loading||renderer().footprintData?.status.error);if(renderer().footprintData.status.error)throw Error(renderer().footprintData.status.error);
      const lastKey=String(start+2*3600000),before=renderer().footprintData.footprints.get(lastKey),total=before.total;
      count++;chart.orchestrator.applyBar(bars().at(-1));
      await waitFor(()=>renderer().footprintData?.footprints.get(lastKey)?.lastTradeId==='25'&&!renderer().footprintData.status.loading);const after=renderer().footprintData.footprints.get(lastKey),increment=requests.at(-1),partial=renderer().footprintData.status.partial;
      let started=false,aborted=false;chartApi.footprints=(body,signal)=>new Promise((resolve,reject)=>{started=true;if(signal.aborted){aborted=true;reject(signal.reason)}else signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason)},{once:true})});
      count++;chart.orchestrator.applyBar(bars().at(-1));await waitFor(()=>started);cell.setPriceStyle('candles');await waitFor(()=>aborted);await settle();
      return {total,afterTotal:after.total,increment,partial,aborted,subscriptions:subscriptions.size,noteHidden:document.querySelector('.cw-footprint-note').hidden,errors};
    `)
    assert.equal(result.afterTotal,result.total+2);assert.equal(result.increment.windows.length,1);assert.equal(result.increment.windows[0].after,'24');assert.equal(result.partial,true);assert.equal(result.aborted,true);assert.equal(result.subscriptions,0);assert.equal(result.noteHidden,true);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
