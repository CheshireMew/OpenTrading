import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
let session
after(async()=>{await session?.close()})
const options={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER}

test('TPO alert form hides disabled groups, freezes actual chart and study settings, and restores persisted progress through a real worker after reload',options,async()=>{
  session??=await browserSession({publicSite:false})
  const page=await session.page(await session.context()),day=86400000,step=1800000,start=Math.floor((Date.now()-3*day)/day)*day
  const info={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:['1m','5m','15m','30m','1h','4h','1d','1w','1M'],metadata:{mintick:.01,basecurrency:'BTC'}}
  const rows=Array.from({length:144},(_,index)=>{const low=index>=48&&index<96?200:100;return {time:start+index*step,closeTime:start+(index+1)*step,open:low,low,high:low+1,close:low+1,volume:1,closed:true}}),requests=[]
  session.respond('/api/v1/chart-workspace/replay/bars',req=>{
    const query=new URL(req.url,'http://fixture').searchParams;requests.push(Object.fromEntries(query))
    const end=Number(query.get('end')),from=query.has('start')?Number(query.get('start')):undefined,limit=Number(query.get('limit')??1000)
    let bars=rows.filter(bar=>(from==null||bar.time>=from)&&bar.closeTime<=end)
    bars=from==null?bars.slice(-limit):bars.slice(0,limit)
    return {symbol:info,timeframe:query.get('timeframe'),bars,source:'fixture'}
  })
  try{
    await page.viewport(1440,1000)
    await page.evaluate(`const {researchApi}=await import('/src/modules/research/api.ts');const {createBrowserResearchApi}=await import('/src/modules/research/browserResearch.ts');Object.assign(researchApi,createBrowserResearchApi(researchApi));`)
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');const {computeBrowserTechnical}=await import('/src/modules/chartWorkspace/browserTechnical.ts');const {recordBrowserTechnical}=await import('/src/modules/research/browserTechnicalAlerts.ts');const {researchApi}=await import('/src/modules/research/api.ts');const {researchTransaction,researchAll}=await import('/src/modules/personal/browserResearchStore.ts');const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const {start,rows}=input,day=86400000;let primary=rows.slice(0,50);
      chartApi.replayBars=chartApi.bars=async query=>{let bars=primary.filter(bar=>(query.start==null||bar.time>=query.start)&&bar.closeTime<=query.end);bars=query.start==null?bars.slice(-(query.limit??1000)):bars.slice(0,query.limit??1000);return {symbol:catalog[0],timeframe:query.timeframe,bars,source:'fixture'}};
      chartApi.previewTechnical=(symbol,spec,signal)=>computeBrowserTechnical(symbol,spec,{signal,adopt:true,end:primary.at(-1).closeTime});
      await setup.chart.setPeriod('30m');await workspace.active.chart.historyComplete();await settle();const cell=workspace.active,chart=cell.chart;
      await chart.setMarket({data:primary});await chart.historyComplete();
      const config={rowSize:'manual',ticksPerRow:100,blockSize:'30m',extendPoc:'none'};
      chart.renderer.applyConfig({timeScale:{timezone:'Etc/UTC'},chartTypes:{tpo:config}});cell.setPriceStyle('tpo');setup.chart.resume();
      await waitFor(()=>renderer().tpoData?.profiles.length&&!renderer().tpoData.status.loading);await settle();
      setup.alertsController.resume();setup.alertsController.show();await settle();
      const button=text=>[...document.querySelectorAll('.price-alert-dialog button')].find(node=>node.textContent.trim()===text);
      const field=label=>[...document.querySelectorAll('.technical-alerts label')].find(node=>node.firstChild.textContent.trim()===label)?.querySelector('input,select');
      const set=(label,value)=>{const node=field(label);if(!node)throw Error('Missing field '+label);node.value=value;node.dispatchEvent(new Event(node.tagName==='SELECT'?'change':'input',{bubbles:true}));};
      button(cw('technicalAlerts')).click();await settle();button(cw('technicalAdd')).click();await settle();const hidden=![...field(cw('technicalKind')).options].some(option=>option.value==='tpo');button(cw('cancel')).click();
      chart.renderer.applyConfig({chartTypes:{tpo:{extendPoc:'untilTouch',extendVah:'forever',extendVal:'forever',showVal:false,splits:[start+day+1800000]}}});
      const native=chart.addNativeIndicator('tpo-periodic',{inputs:{...config,ticksPerRow:200,extendPoc:'forever'}});
      await waitFor(()=>renderer().tpoData.settings.extendPoc==='untilTouch'&&!renderer().tpoData.status.loading&&renderer().tpoSources.get(native.id)?.profiles.length&&!renderer().tpoSources.get(native.id).status.loading);await settle();
      button(cw('technicalAdd')).click();await settle();
      const sourceCount=field(cw('technicalTpoSource')).options.length,conditions=[...field(cw('alertCondition')).options].map(option=>option.value);
      set(cw('technicalTpoSource'),native.id);await settle();const nativeParameters=document.querySelector('.technical-alerts').textContent;
      set(cw('technicalTpoSource'),'tpo');set(cw('technicalCooldown'),'0');set(cw('technicalWarmup'),'2');await settle();
      const check=document.querySelector('.technical-notify input');check.checked=false;check.dispatchEvent(new Event('change',{bubbles:true}));
      button(cw('technicalSave')).click();await waitFor(()=>!setup.alertsController.saving.value);await settle();
      const rule=(await researchApi.getWorkbench()).alerts[0];if(!rule)throw Error(setup.alertsController.error.value+' / '+document.querySelector('.technical-alerts').textContent);
      const spec=JSON.parse(rule.configuration.technical),seed=spec.seeds[catalog[0].id];
      cell.setPriceStyle('candles');chart.renderer.applyConfig({chartTypes:{tpo:{ticksPerRow:300,splits:[]}}});native.remove();await settle();
      button(cw('alertEdit')).click();await settle();const restored={source:field(cw('technicalTpoSource')).value,level:field(cw('alertCondition')).value,text:document.querySelector('.technical-alerts').textContent};button(cw('cancel')).click();
      primary=rows.slice(0,97);const computed=await computeBrowserTechnical(catalog[0].id,{...spec,seed_start:seed.start},{after:seed.through,checkpoint:seed.checkpoint,end:primary.at(-1).closeTime});
      const commits=await Promise.all([recordBrowserTechnical(rule,catalog[0].id,computed),recordBrowserTechnical(rule,catalog[0].id,computed)]);
      const saved=(await researchApi.getWorkbench()).alerts[0],state=JSON.parse(saved.configuration.technicalState).symbols[catalog[0].id],events=await researchTransaction('readonly',tx=>researchAll(tx,'events','entity',rule.id));
      setup.alertsController.pause();setup.alertsController.open.value=false;setup.chart.pause();app.unmount();
      return {hidden,sourceCount,conditions,nativeParameters,restored,spec,commits,state,alerts:computed.alerts,events:events.filter(event=>event.kind==='alert_triggered').length,errors};
    `,{start,rows})
    assert.equal(result.hidden,true);assert.equal(result.sourceCount,2);assert.deepEqual(result.conditions,['Poc','Vah']);assert.ok(result.nativeParameters.includes('200'))
    assert.equal(result.spec.kind,'tpo');assert.equal(result.spec.engine,'TPO/opentrading-1');assert.equal(result.spec.tpo.ticksPerRow,100);assert.equal(result.spec.tpo.origin,'chart');assert.deepEqual(result.spec.tpo.splits,[start+day+step]);assert.equal(result.spec.tpo.extendVal,'none')
    assert.equal(result.restored.source,'frozen');assert.equal(result.restored.level,'Poc');assert.ok(result.restored.text.includes('100'));assert.ok(result.restored.text.includes('拆分 1'))
    assert.deepEqual(result.commits.slice().sort(),[0,1]);assert.equal(result.alerts.length,1);assert.equal(result.alerts[0].price,100.5);assert.equal(result.events,1);assert.deepEqual(result.errors,[])
    assert.ok(requests.some(query=>query.start===String(start+day+step)));assert.equal(result.state.checkpoint.levels.some(level=>level.price===100.5),false)
    await page.navigate(session.origin+'/__tests__/blank')
    const reloaded=await page.evaluate(`
      const {researchTransaction,researchAll}=await import('/src/modules/personal/browserResearchStore.ts');const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');const {computeBrowserTechnical}=await import('/src/modules/chartWorkspace/browserTechnical.ts');const {recordBrowserTechnical}=await import('/src/modules/research/browserTechnicalAlerts.ts');
      const rules=await researchTransaction('readonly',tx=>researchAll(tx,'alerts')),rule=rules[0],spec=JSON.parse(rule.configuration.technical),state=JSON.parse(rule.configuration.technicalState).symbols[input.info.id];
      chartApi.replayBars=async query=>{let bars=input.rows.slice(0,98).filter(bar=>(query.start==null||bar.time>=query.start)&&bar.closeTime<=query.end);bars=query.start==null?bars.slice(-(query.limit??1000)):bars.slice(0,query.limit??1000);return {symbol:input.info,timeframe:query.timeframe,bars,source:'fixture'}};
      const result=await computeBrowserTechnical(input.info.id,{...spec,seed_start:state.seed_start},{after:state.through,checkpoint:state.checkpoint,end:input.rows[97].closeTime});
      const count=await recordBrowserTechnical(rule,input.info.id,result),events=await researchTransaction('readonly',tx=>researchAll(tx,'events','entity',rule.id));return {alerts:result.alerts.length,count,events:events.filter(event=>event.kind==='alert_triggered').length,through:result.through};
    `,{info,rows})
    assert.deepEqual(reloaded,{alerts:0,count:0,events:1,through:rows[97].closeTime})
  }finally{await page.close()}
})
