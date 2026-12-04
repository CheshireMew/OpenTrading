import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
let session
after(async()=>{await session?.close()})
const options={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER}
test('TPO charts paint real profiles, persist context-menu edits, export rows and keep independent periodic and session studies',options,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    await page.viewport(1440,1000);assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');const {chartCsv}=await import('/src/modules/chartWorkspace/chartExport.ts');const {TPO_STATS}=await import('/src/modules/chartWorkspace/tpoChart.ts');const {OpenTradingProvider}=await import('/src/modules/chartWorkspace/provider.ts');const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const cell=workspace.active,chart=cell.chart,day=86400000,start=Math.floor((Date.now()-2*day)/day)*day,patterns=[[100,102],[101,103],[101,104],[102,104]],samples=[],parents=[];
      for(let date=0;date<2;date++)for(let block=0;block<4;block++)for(let sub=0;sub<6;sub++){const time=start+date*day+block*1800000+sub*300000,low=patterns[block][0]+date*10,high=patterns[block][1]+date*10;samples.push({time,closeTime:time+300000,open:low,high,low,close:high,volume:10/6,closed:true})}
      for(let date=0;date<2;date++)for(let i=0;i<2;i++){const rows=samples.filter(bar=>bar.time>=start+date*day+i*3600000&&bar.time<start+date*day+(i+1)*3600000);parents.push({time:rows[0].time,closeTime:rows.at(-1).closeTime,open:rows[0].open,high:Math.max(...rows.map(bar=>bar.high)),low:Math.min(...rows.map(bar=>bar.low)),close:rows.at(-1).close,volume:20,closed:true})}
      const requests=[];chartApi.replayBars=chartApi.bars=async query=>{requests.push(query);if(query.timeframe!=='5m')throw Error('Unexpected TPO source '+query.timeframe);return {symbol:catalog[0],timeframe:'5m',bars:samples.filter(bar=>bar.time>=(query.start??0)&&bar.closeTime<=query.end).slice(0,query.limit??1000),source:'fixture'}};
      const subscriptions=new Set();OpenTradingProvider.prototype.subscribe=function(symbol,tf,listener){const entry={symbol,tf,listener};subscriptions.add(entry);return()=>subscriptions.delete(entry)};
      await chart.setMarket({data:parents});await chart.historyComplete();
      const config={rowSize:'manual',ticksPerRow:100,session:'custom',session1StartHour:0,session1StartMinute:0,session1EndHour:2,session1EndMinute:0,summary:true};
      document.querySelector('.vela-widget-style').click();await settle();const menu=document.body.textContent.includes(cw('tpoTitle'));document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      chart.renderer.applyConfig({timeScale:{timezone:'Etc/UTC'},chartTypes:{tpo:config}});cell.setPriceStyle('tpo');setup.chart.resume();
      const timeline=chart.renderer.get('opentrading.priceTimeline');timeline.restore({barSpacing:180,rightOffset:2});
      await waitFor(()=>renderer().tpoData?.profiles.length===2&&!renderer().tpoData.status.loading||renderer().tpoData?.status.error);if(renderer().tpoData.status.error)throw Error(renderer().tpoData.status.error);await settle();
      const originalStats=chart.indicators().find(handle=>handle.nativeType===TPO_STATS)?.id;await chart.setMarket({data:parents.map(bar=>({...bar}))});await chart.historyComplete();await waitFor(()=>renderer().tpoData?.profiles.length===2&&!renderer().tpoData.status.loading);chart.renderer.get('opentrading.priceTimeline').restore({barSpacing:180,rightOffset:2});await settle();const statsRetained=chart.indicators().find(handle=>handle.nativeType===TPO_STATS)?.id===originalStats;
      const initial=renderer().tpoData.profiles.map(profile=>({volume:profile.totalVolume,tpo:profile.totalTpo,complete:profile.complete,rows:profile.rows.length})),csv=chartCsv(cell),source=renderer().tpoData,first=source.profiles[0],pane=renderer().scene.panes.get('price'),y=renderer().coords.priceToY(101.5,pane.scale,pane.bounds);
      let selected;for(let x=1;x<renderer().coords.width;x++){const hit=source.hit(x,y);if(hit?.profile===first.id&&hit.block===2){selected={x,y,hit};break}}if(!selected)throw Error('No TPO block hit area');
      const layer=renderer().extLayers.find(layer=>layer.def.id==='tpo'),pixel=layer.canvas.getContext('2d').getImageData(Math.round(selected.x*renderer().coords.dpr),Math.round(selected.y*renderer().coords.dpr),1,1).data[3],stats=chart.indicators().find(handle=>handle.nativeType===TPO_STATS);
      const statsModel=renderer().scene.indicators.get(stats.id),statsPane=renderer().scene.panes.get(statsModel.paneId),statsLayer=renderer().extLayers.find(layer=>layer.def.id===TPO_STATS),statsContext=statsLayer.canvas.getContext('2d'),statsInside=statsContext.getImageData(5,Math.round((statsPane.bounds.top+10)*renderer().coords.dpr),1,1).data[3],statsOutside=statsContext.getImageData(5,5,1,1).data[3];
      const bounds=renderer().cursorSurface.plot.getBoundingClientRect();renderer().cursorSurface.plot.dispatchEvent(new MouseEvent('contextmenu',{clientX:bounds.left+selected.x,clientY:bounds.top+selected.y,bubbles:true,cancelable:true}));await settle();
      const text=cw('tpoSplit'),entry=[...document.querySelectorAll('body *')].find(node=>node.children.length===0&&node.textContent.trim()===text);if(!entry)throw Error('Missing TPO split action');entry.click();
      await waitFor(()=>renderer().tpoData.profiles.length===3&&!renderer().tpoData.status.loading);await settle();const saved=chart.renderer.getConfig().chartTypes.tpo,snapshot=JSON.stringify(setup.chart.snapshot()),splitVolume=renderer().tpoData.profiles.reduce((sum,profile)=>sum+profile.totalVolume,0);
      const right=renderer().tpoData.profiles[1];renderer().tpoData.edit('merge',{profile:right.id});await waitFor(()=>renderer().tpoData.profiles.length===2&&!renderer().tpoData.status.loading);
      setup.indicatorsOpen=true;await settle();const entries=[...document.querySelectorAll('.indicator-library .indicator-name')],pickerHasSession=entries.some(node=>node.textContent===cw('tpoSessionStudy')),periodicEntry=entries.find(node=>node.textContent===cw('tpoPeriodic'));if(!periodicEntry)throw Error('Missing periodic TPO picker entry');periodicEntry.click();const periodic=chart.indicators().filter(handle=>handle.nativeType==='tpo-periodic').at(-1);periodic.setInputs(config);const sessionStudy=chart.addNativeIndicator('tpo-session',{inputs:{...config,ticksPerRow:200}});
      try{await waitFor(()=>renderer().tpoSources.get(periodic.id)?.profiles.length===2&&renderer().tpoSources.get(sessionStudy.id)?.profiles.length===2&&!renderer().tpoSources.get(periodic.id).status.loading&&!renderer().tpoSources.get(sessionStudy.id).status.loading)}catch(error){throw Error(error.message+' / '+JSON.stringify({sources:[...renderer().tpoSources.values()].map(source=>({id:source.id,status:source.status,session:source.settings.session,zone:source.timezone,profiles:source.profiles.length})),ids:[periodic.id,sessionStudy.id],errors}))}await settle();
      const independent=[periodic,sessionStudy].map(handle=>({step:renderer().tpoSources.get(handle.id).profiles[0].rowSize,tpo:renderer().tpoSources.get(handle.id).profiles[0].totalTpo,volume:renderer().tpoSources.get(handle.id).profiles[0].totalVolume}));
      cell.setPriceStyle('candles');await settle();const removedStats=!chart.indicators().some(handle=>handle.nativeType===TPO_STATS),keptStudies=chart.indicators().filter(handle=>['tpo-periodic','tpo-session'].includes(handle.nativeType)).length;
      periodic.remove();sessionStudy.remove();await settle();return {initial,csv,pixel,menu,pickerHasSession,stats:!!stats,statsRetained,statsInside,statsOutside,saved,snapshot,splitVolume,independent,removedStats,keptStudies,subscriptions:[...subscriptions].map(item=>item.tf),sourceTf:requests.map(query=>query.timeframe),errors};
    `)
    assert.equal(result.initial.length,2);assert.ok(result.initial.every(profile=>profile.tpo===13&&profile.complete&&profile.rows===5&&Math.abs(profile.volume-40)<1e-8));assert.ok(result.pixel>0);assert.equal(result.menu,true);assert.equal(result.pickerHasSession,true);assert.equal(result.stats,true);assert.equal(result.statsRetained,true);assert.ok(result.statsInside>0);assert.equal(result.statsOutside,0)
    assert.ok(result.csv.includes('profile_start_utc'));assert.ok(result.csv.includes('tpo_count'));assert.equal(result.csv.split('\r\n').length,11);assert.equal(result.saved.splits.length,1);assert.ok(result.snapshot.includes('"splits":['));assert.ok(Math.abs(result.splitVolume-80)<1e-8)
    assert.deepEqual(result.independent.map(item=>item.step),[1,2]);assert.ok(result.independent.every(item=>Math.abs(item.volume-40)<1e-8));assert.equal(result.removedStats,true);assert.equal(result.keptStudies,2);assert.ok(!result.subscriptions.includes('5m'));assert.ok(result.sourceTf.every(tf=>tf==='5m'));assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
test('TPO autoscale includes the whole visible profile and preserves an explicitly chosen price range',options,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');await setup.chart.setPeriod('30m');await workspace.active.chart.historyComplete();await settle();
      const cell=workspace.active,chart=cell.chart,start=Math.floor((Date.now()-86400000)/86400000)*86400000,source=Array.from({length:24},(_,i)=>({time:start+i*300000,closeTime:start+(i+1)*300000,open:106,high:i<6?200:110,low:i<6?100:105,close:108,volume:1,closed:true}));
      const bars=Array.from({length:4},(_,i)=>({time:start+i*1800000,closeTime:start+(i+1)*1800000,open:106,high:i===0?200:110,low:i===0?100:105,close:108,volume:6,closed:true}));
      chartApi.replayBars=chartApi.bars=async query=>({symbol:catalog[0],timeframe:query.timeframe,bars:source.filter(bar=>bar.time>=query.start&&bar.closeTime<=query.end).slice(0,query.limit??1000),source:'fixture'});
      await chart.setMarket({data:bars});await chart.historyComplete();chart.renderer.applyConfig({timeScale:{timezone:'Etc/UTC'},chartTypes:{tpo:{rowSize:'manual',ticksPerRow:500,session:'custom',session1StartHour:0,session1StartMinute:0,session1EndHour:2,session1EndMinute:0}}});cell.setPriceStyle('tpo');setup.chart.resume();
      await waitFor(()=>renderer().tpoData?.profiles.length===1&&!renderer().tpoData.status.loading||renderer().tpoData?.status.error);if(renderer().tpoData.status.error)throw Error(renderer().tpoData.status.error);
      const timeline=chart.renderer.get('opentrading.priceTimeline');timeline.restore({barSpacing:700,rightOffset:.1});renderer().restorePriceScale(null);await settle();
      const automatic={...renderer().scene.panes.get('price').scaleTarget},from=renderer().coords.visibleLogicalRange().from;
      renderer().restorePriceScale({min:105,max:115});await settle();const manual={...renderer().scene.panes.get('price').scaleTarget};
      return {automatic,manual,from,errors};
    `)
    assert.ok(result.from>1,JSON.stringify(result));assert.ok(result.automatic.min<=100,JSON.stringify(result));assert.ok(result.automatic.max>=205,JSON.stringify(result));assert.equal(result.manual.min,105);assert.equal(result.manual.max,115);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
