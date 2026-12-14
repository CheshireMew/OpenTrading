import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
let session
after(async()=>{await session?.close()})
const options={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER}
test('the actual Pine chart worker reads finer footprints and cancels the pending transport on stop',options,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts');const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {sharedMarketStream}=await import('/src/modules/chartWorkspace/marketStream.ts');
      const subscriptions=new Set();sharedMarketStream.subscribe=(symbol,tf)=>{const item={symbol,tf};subscriptions.add(item);return()=>subscriptions.delete(item)};
      const info={...catalog[0],metadata:{mintick:1},timeframes:['1m','5m']},start=Math.floor(Date.now()/300000)*300000-600000;
      const minutes=Array.from({length:10},(_,i)=>({time:start+i*60000,closeTime:start+(i+1)*60000,open:i%2?12:10,high:12,low:10,close:i%2?10:12,volume:10,closed:true}));
      const bars=[0,1].map(i=>({time:start+i*300000,closeTime:start+(i+1)*300000,open:i?12:10,high:12,low:10,close:i?10:12,volume:50,closed:true}));
      chartApi.bars=async query=>({symbol:info,timeframe:query.timeframe,bars:minutes.filter(bar=>bar.time>=query.start&&bar.time<=query.end)});
      const engine=new OpenTradingPineEngine(()=>[info]),prepared=await engine.prepare(['//@version=6','indicator("Footprint worker")','footprint fp=request.footprint(1)','plot(fp.delta(),"Delta")','plot(fp.rows().size(),"Rows")','plot(fp.poc().down_price(),"POC")'].join(String.fromCharCode(10)),'footprint-worker');
      const request={prepared,bars,market:{symbol:'opentrading:'+info.id,timeframe:'5',symbolInfo:{ticker:info.symbol,currency:'USDT',mintick:1,timezone:'Etc/UTC',session:'24x7'}},mode:'static',fetchSeries:async()=>[]};let execution,model;
      try{
        const output=await new Promise((resolve,reject)=>{execution=engine.execute(request,{onModel:value=>{model=value},onDone:()=>resolve(model),onError:reject})});
        const values=title=>output.series.find(series=>series.title===title).points.map(point=>point.value),delta=values('Delta'),rows=values('Rows'),poc=values('POC');execution.stop();
        let started=false,aborted=false,late=0;chartApi.bars=(query,signal)=>new Promise((resolve,reject)=>{started=true;signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason)},{once:true})});
        execution=engine.execute(request,{onModel:()=>late++,onError:()=>late++});await waitFor(()=>started);execution.stop();await waitFor(()=>aborted);await settle();
        return {delta,rows,poc,aborted,late,subscriptions:subscriptions.size,errors};
      }finally{execution?.stop();engine.terminate()}
    `)
    assert.deepEqual(result.delta,[10,-10]);assert.deepEqual(result.rows,[3,3]);assert.deepEqual(result.poc,[10,10]);assert.equal(result.aborted,true);assert.equal(result.late,0);assert.equal(result.subscriptions,0);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
test('the real footprint alert form freezes chart calculation settings, runs its worker and restores the saved values',options,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context()),requests=[]
  session.respond('/api/v1/chart-workspace/footprints',async req=>{
    let body='';for await(const chunk of req)body+=chunk;const query=JSON.parse(body);requests.push(query)
    return {symbol:{id:query.symbol},source:'binance:aggressor',footprints:query.windows.map((window,index)=>({...window,rowSize:query.ticks_per_row*.01,firstTradeId:String(index*2+1),lastTradeId:String(index*2+2),tradeCount:2,buyVolume:16,sellVolume:4,minDelta:0,maxDelta:16,complete:true,rows:[{price:100,buyVolume:16,sellVolume:4,tradeCount:2}]}))}
  })
  try{
    await page.evaluate(`const {researchApi}=await import('/src/modules/research/api.ts');const {createBrowserResearchApi}=await import('/src/modules/research/browserResearch.ts');Object.assign(researchApi,createBrowserResearchApi(researchApi));`)
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');const {computeBrowserTechnical}=await import('/src/modules/chartWorkspace/browserTechnical.ts');const {researchApi}=await import('/src/modules/research/api.ts');const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      await setup.chart.setPeriod('1m');await workspace.active.chart.historyComplete();await settle();
      const cell=workspace.active,chart=cell.chart,end=Math.floor(Date.now()/60000)*60000,rows=Array.from({length:4},(_,i)=>({time:end-(4-i)*60000,closeTime:end-(3-i)*60000,open:100,high:102,low:99,close:101,volume:20,closed:true}));
      chartApi.replayBars=async query=>{const bars=rows.filter(bar=>(query.start==null||bar.time>=query.start)&&bar.closeTime<=query.end);return {symbol:catalog[0],timeframe:query.timeframe,bars:query.start==null?bars.slice(-(query.limit??1000)):bars.slice(0,query.limit??1000),source:'fixture'}};
      // Preview up to the fixture's last close even if the form crosses a minute boundary.
      chartApi.previewTechnical=(symbol,spec,signal)=>computeBrowserTechnical(symbol,spec,{signal,adopt:true,end});await chart.setMarket({data:rows});await chart.historyComplete();
      chart.renderer.applyConfig({chartTypes:{footprint:{rowSize:'manual',ticksPerRow:100,calculation:'ticks',imbalancePct:250,stackedLevels:2,maxTicks:12345}}});cell.setPriceStyle('footprint');await settle();
      setup.alertsController.resume();setup.alertsController.show();await settle();
      const button=text=>[...document.querySelectorAll('.price-alert-dialog button')].find(node=>node.textContent.trim()===text),field=label=>[...document.querySelectorAll('.technical-alerts label')].find(node=>node.firstChild.textContent.trim()===label)?.querySelector('input,select');
      const set=(label,value)=>{const node=field(label);if(!node)throw Error('Missing '+label);node.value=value;node.dispatchEvent(new Event(node.tagName==='SELECT'?'change':'input',{bubbles:true}))};
      button(cw('technicalAlerts')).click();await settle();button(cw('technicalAdd')).click();await settle();
      const captured={kind:field(cw('technicalKind')).value,calculation:field(cw('footprintCalculation')).value,ticks:field(cw('footprintTicksPerRow')).value};
      set(cw('alertCondition'),'gt');set(cw('technicalValue'),'0');await settle();const valid=document.querySelector('.technical-alerts form').checkValidity();
      button(cw('technicalSave')).click();await waitFor(()=>!setup.alertsController.saving.value);await settle();
      const rule=(await researchApi.getWorkbench()).alerts[0];if(!rule)throw Error(setup.alertsController.error.value+' / '+document.querySelector('.technical-alerts').textContent);const spec=JSON.parse(rule.configuration.technical);
      cell.setPriceStyle('candles');chart.renderer.applyConfig({chartTypes:{footprint:{ticksPerRow:500,calculation:'aggregated'}}});button(cw('alertEdit')).click();await settle();
      const restored={kind:field(cw('technicalKind')).value,calculation:field(cw('footprintCalculation')).value,ticks:field(cw('footprintTicksPerRow')).value};
      rows.push({...rows.at(-1),time:end,closeTime:end+60000});const result=await computeBrowserTechnical(catalog[0].id,{...spec,seed_start:spec.seeds[catalog[0].id].start},{after:spec.seeds[catalog[0].id].through,end:end+60000});
      setup.alertsController.pause();setup.alertsController.open.value=false;return {captured,restored,spec,valid,alerts:result.alerts,through:result.through,end:end+60000,errors};
    `)
    assert.deepEqual(result.captured,{kind:'footprint',calculation:'ticks',ticks:'100'});assert.deepEqual(result.restored,result.captured);assert.equal(result.valid,true);assert.equal(result.spec.footprint.imbalancePct,250);assert.equal(result.spec.footprint.stackedLevels,2);assert.equal(result.spec.footprint.maxTicks,12345);assert.equal(result.alerts.length,1);assert.ok(result.alerts[0].message.includes('Delta: 12'));assert.equal(result.through,result.end);assert.ok(requests.length>=2);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
