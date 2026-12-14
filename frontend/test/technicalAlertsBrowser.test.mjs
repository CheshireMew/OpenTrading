import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
let session
after(async()=>{await session?.close()})
const browser={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER}

test('the real form freezes chart settings and keyed lines, restores them after a style change and commits every same-time event once',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    await page.evaluate(`const {researchApi}=await import('/src/modules/research/api.ts');const {createBrowserResearchApi}=await import('/src/modules/research/browserResearch.ts');Object.assign(researchApi,createBrowserResearchApi(researchApi));`)
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {computeBrowserTechnical}=await import('/src/modules/chartWorkspace/browserTechnical.ts');
      const {recordBrowserTechnical}=await import('/src/modules/research/browserTechnicalAlerts.ts');
      const {researchApi}=await import('/src/modules/research/api.ts');
      const {researchTransaction,researchAll}=await import('/src/modules/personal/browserResearchStore.ts');
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      await setup.chart.setPeriod('1m');await workspace.active.chart.historyComplete();await settle();
      const cell=workspace.active,chart=cell.chart,end=Math.floor(Date.now()/60000)*60000;
      const rows=[100,101,104,99,108].map((close,i)=>({time:end-(5-i)*60000,closeTime:end-(4-i)*60000,open:close,high:close,low:close,close,volume:20,closed:true}));
      chartApi.replayBars=async query=>{const bars=rows.filter(bar=>(query.start==null||bar.time>=query.start)&&bar.closeTime<=query.end);return {symbol:catalog[0],timeframe:query.timeframe,source:'fixture',bars:query.start==null?bars.slice(-(query.limit??1000)):bars.slice(0,query.limit??1000)}};
      chartApi.previewTechnical=(symbol,spec,signal)=>computeBrowserTechnical(symbol,spec,{signal,adopt:true});
      await chart.setMarket({data:rows});await chart.historyComplete();
      chart.renderer.applyConfig({chartTypes:{renko:{method:'traditional',source:'close',boxSize:1}}});cell.setPriceStyle('renko');await settle();
      const timeline=chart.renderer.get('opentrading.priceTimeline'),points=[timeline.pointAt(1.25,100),timeline.pointAt(2.25,100)];
      const line=chart.drawings.add('trendline',{anchors:points});
      setup.alertsController.resume();setup.alertsController.show();await settle();
      const button=text=>[...document.querySelectorAll('.price-alert-dialog button')].find(node=>node.textContent.trim()===text);
      const field=label=>[...document.querySelectorAll('.technical-alerts label')].find(node=>node.firstChild.textContent.trim()===label)?.querySelector('input,select');
      const set=(label,value)=>{const node=field(label);if(!node)throw Error('Missing field '+label);node.value=value;node.dispatchEvent(new Event(node.tagName==='SELECT'?'change':'input',{bubbles:true}));};
      button(cw('technicalAlerts')).click();await settle();button(cw('technicalAdd')).click();await settle();
      const captured={type:field(cw('technicalChartCalculation')).value,size:field(cw('priceChartBox')).value};
      set(cw('technicalLeft'),'close');set(cw('technicalRight'),'trendline');set(cw('alertCondition'),'gt');set(cw('technicalCooldown'),'0');await settle();
      const picker=document.querySelector('select[aria-label="'+cw('technicalPickLine')+'"]');picker.value=line.id;picker.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      const anchors=[1,2].map(index=>field(cw('technicalAnchorBar',{index})).value),valid=document.querySelector('.technical-alerts form').checkValidity();
      button(cw('technicalSave')).click();await waitFor(()=>!setup.alertsController.saving.value);await settle();
      const rule=(await researchApi.getWorkbench()).alerts[0];if(!rule)throw Error(setup.alertsController.error.value+' / '+document.querySelector('.technical-alerts').textContent);
      const spec=JSON.parse(rule.configuration.technical),description=document.querySelector('.technical-list article').textContent;
      cell.setPriceStyle('candles');chart.renderer.applyConfig({chartTypes:{renko:{boxSize:5}}});
      button(cw('alertEdit')).click();await settle();const restored={type:field(cw('technicalChartCalculation')).value,size:field(cw('priceChartBox')).value};
      rows.push({...rows.at(-1),time:end,closeTime:end+60000,open:112.75,high:112.75,low:112.75,close:112.75});
      const computed=await computeBrowserTechnical(catalog[0].id,{...spec,seed_start:spec.seeds[catalog[0].id].start},{after:spec.seeds[catalog[0].id].through,end:end+60000});
      const commits=await Promise.all([recordBrowserTechnical(rule,catalog[0].id,computed),recordBrowserTechnical(rule,catalog[0].id,computed)]);
      const events=await researchTransaction('readonly',tx=>researchAll(tx,'events','entity',rule.id));
      setup.alertsController.pause();setup.alertsController.open.value=false;
      return {captured,restored,anchors,valid,spec,description,barCount:computed.barCount,sourceBarCount:computed.sourceBarCount,calculated:computed.alerts.map(event=>({id:event.id,time:event.time})),commits,events:events.filter(event=>event.kind==='alert_triggered').map(event=>event.payload.sourceEvent),errors};
    `)
    assert.deepEqual(result.captured,{type:'renko',size:'1'});assert.deepEqual(result.restored,result.captured);assert.equal(result.valid,true)
    assert.deepEqual(result.anchors,['1.25','2.25']);assert.equal(result.spec.chart.type,'renko');assert.equal(result.spec.chart.boxSize,1)
    const condition=result.spec.conditions[0];assert.equal(condition.time1,condition.time2);assert.notEqual(condition.bar_key1,condition.bar_key2)
    assert.equal(result.calculated.length,4);assert.equal(new Set(result.calculated.map(event=>event.id)).size,4);assert.equal(new Set(result.calculated.map(event=>event.time)).size,1)
    assert.deepEqual(result.commits.slice().sort(),[0,4]);assert.equal(result.events.length,4);assert.ok(result.barCount>result.sourceBarCount);assert.ok(result.description.includes('Renko'));assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('technical alert form freezes watchlist histories, uses the actual worker and keeps atomic browser progress',browser,async()=>{
  session??=await browserSession({publicSite:false})
  const page=await session.page(await session.context())
  try{
    await page.evaluate(`
      const {researchApi}=await import('/src/modules/research/api.ts');
      const {createBrowserResearchApi}=await import('/src/modules/research/browserResearch.ts');
      Object.assign(researchApi,createBrowserResearchApi(researchApi));
    `)
    assert.deepEqual(await mountWorkspace(page),[])
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {computeBrowserTechnical}=await import('/src/modules/chartWorkspace/browserTechnical.ts');
      const {recordBrowserTechnical}=await import('/src/modules/research/browserTechnicalAlerts.ts');
      const {researchApi}=await import('/src/modules/research/api.ts');
      const {researchTransaction,researchGet,researchAll}=await import('/src/modules/personal/browserResearchStore.ts');
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      const {periodStart,periodEnd}=await import('/src/modules/chartWorkspace/intervals.mjs');
      const {addCustomPeriod}=await import('/src/modules/chartWorkspace/customPeriods.ts');
      for(const symbol of setup.symbols.slice(0,2))symbol.metadata.custom_timeframes={m:1440,h:24,d:365,w:52,M:12};
      await addCustomPeriod('7m');
      const end=periodStart(Date.now(),'7m'),times=[];let previous=end;
      for(let i=0;i<5;i++){previous=periodStart(previous-1,'7m');times.unshift(previous)};
      const histories=Object.fromEntries(catalog.slice(0,2).map((symbol,index)=>[symbol.id,[100,101,99,102,99].map((close,i)=>({time:times[i],closeTime:periodEnd(times[i],'7m'),open:close,high:close+1,low:close-1,close,volume:20,closed:true})).slice(index)]));
      chartApi.replayBars=async query=>{const info=catalog.find(symbol=>symbol.id===query.symbol),rows=histories[query.symbol].filter(bar=>(query.start==null||bar.time>=query.start)&&bar.closeTime<=query.end);return {symbol:info,timeframe:query.timeframe,source:'fixture',bars:query.start==null?rows.slice(-(query.limit??1000)):rows.slice(0,query.limit??1000)}};
      chartApi.previewTechnical=(symbol,spec,signal)=>computeBrowserTechnical(symbol,spec,{signal,adopt:true});
      setup.watchlists[0].data.symbols=catalog.slice(0,2).map(symbol=>symbol.id);
      setup.alertsController.resume();setup.alertsController.show();await settle();
      const button=text=>[...document.querySelectorAll('.price-alert-dialog button')].find(node=>node.textContent.trim()===text);
      const set=(label,value)=>{const node=[...document.querySelectorAll('.technical-alerts label')].find(node=>node.firstChild.textContent.trim()===label)?.querySelector('input,select');if(!node)throw Error('Missing form field '+label);node.value=value;node.dispatchEvent(new Event(node.tagName==='SELECT'?'change':'input',{bubbles:true}));};
      button(cw('technicalAlerts')).click();await settle();button(cw('technicalAdd')).click();await settle();
      set(cw('technicalScope'),'default');set(cw('period'),'7m');set(cw('technicalLeft'),'close');set(cw('technicalValue'),'100');await settle();
      button(cw('technicalSave')).click();await waitFor(()=>!setup.alertsController.saving.value);await settle();
      let rules=(await researchApi.getWorkbench()).alerts;
      if(!rules.length)throw Error('Technical save failed: '+setup.alertsController.error.value+' / '+document.body.textContent.slice(-1600));
      const rule=rules[0],spec=JSON.parse(rule.configuration.technical),savedSeeds=spec.seeds;
      const priceLines=workspace.active.chart.alerts?.list?.()??[];
      const rejectedPriceCounts=await (await import('/src/modules/research/browserResearch.ts')).evaluateBrowserPriceAlerts({type:'bar',symbol:catalog[0].id,timeframe:'1m',live:true,observed_at:Date.now(),bar:{time:Date.now(),close:105,high:105,low:105,open:105}},[rule]);
      const first=histories[catalog[0].id],last=first.at(-1);first.push({...last,time:last.closeTime,closeTime:periodEnd(last.closeTime,'7m'),open:99,high:103,low:98,close:102});
      const computed=await computeBrowserTechnical(catalog[0].id,{...spec,seed_start:spec.seeds[catalog[0].id].start},{after:spec.seeds[catalog[0].id].through,end:first.at(-1).closeTime});
      const counts=await Promise.all([recordBrowserTechnical(rule,catalog[0].id,computed),recordBrowserTechnical(rule,catalog[0].id,computed)]);
      const events=await researchTransaction('readonly',tx=>researchAll(tx,'events','entity',rule.id));
      const current=await researchTransaction('readonly',tx=>researchGet(tx,'alerts',rule.id));
      await researchApi.updateAlert(rule.id,{symbol:rule.symbol,name:'Edited',metric:rule.metric,operator:rule.operator,threshold:rule.threshold,cooldownMinutes:rule.cooldownMinutes,enabled:true,notificationChannels:[],configuration:rule.configuration,expectedVersion:rule.version});
      const stale=await recordBrowserTechnical(rule,catalog[1].id,{...computed,symbol:catalog[1]});
      setup.alertsController.pause();setup.alertsController.open.value=false;
      return {timeframe:spec.timeframe,savedSeeds,targets:spec.symbols,priceLines:priceLines.length,rejectedPriceCounts,counts,stale,triggers:events.filter(event=>event.kind==='alert_triggered').map(event=>({symbol:event.symbol,source:event.payload.sourceEvent})),state:JSON.parse(current.configuration.technicalState),errors};
    `)
    assert.equal(result.targets.length,2)
    assert.equal(result.timeframe,'7m')
    assert.notEqual(result.savedSeeds[result.targets[0]].start,result.savedSeeds[result.targets[1]].start)
    assert.equal(result.priceLines,0);assert.equal(result.rejectedPriceCounts,0)
    assert.deepEqual(result.counts.slice().sort(),[0,1]);assert.equal(result.triggers.length,1)
    assert.equal(result.triggers[0].symbol,result.targets[0]);assert.equal(result.stale,0)
    assert.equal(result.state.symbols[result.targets[0]].through,result.triggers[0].source.time)
    assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('browser monitoring triggers saved conditions off-chart and expires rules without a quote',browser,async()=>{
  session??=await browserSession({publicSite:false})
  const page=await session.page(await session.context())
  try{
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {computeBrowserTechnical}=await import('/src/modules/chartWorkspace/browserTechnical.ts');
      const {armTechnicalSpec}=await import('/src/modules/chartWorkspace/technicalAlertRules.ts');
      const {evaluateBrowserTechnicalAlerts}=await import('/src/modules/research/browserTechnicalAlerts.ts');
      const {createBrowserResearchApi}=await import('/src/modules/research/browserResearch.ts');
      const api=createBrowserResearchApi({});
      const originalNow=Date.now,step=60000,initial=Math.floor(originalNow()/step)*step;
      let clock=initial+1000,deliveries=0;Date.now=()=>clock;
      const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'Test',exchange:'binance',market:'spot',currency:'USDT',timeframes:['1m'],timezone:'Etc/UTC',metadata:{mintick:.01}};
      const rows=[100,101,99].map((close,i)=>({time:initial-(3-i)*step,closeTime:initial-(2-i)*step,open:close,high:close+1,low:close-1,close,volume:20,closed:true}));
      chartApi.replayBars=async query=>{const filtered=rows.filter(bar=>(query.start==null||bar.time>=query.start)&&bar.closeTime<=query.end);return {symbol,timeframe:'1m',source:'fixture',bars:query.start==null?filtered.slice(-query.limit):filtered.slice(0,query.limit)}};
      chartApi.previewTechnical=(id,spec,signal)=>computeBrowserTechnical(id,spec,{signal,adopt:true});
      try{
        const armed=await armTechnicalSpec({version:1,kind:'conditions',combine:'all',timeframe:'1m',initial_bars:3,conditions:[{left:'close',right:'number',value:100,operator:'crosses_above'}]},[symbol.id]);
        const payload={symbol:symbol.name,name:'Off chart',metric:'chart_technical',operator:'gte',threshold:1,enabled:true,cooldownMinutes:0,notificationChannels:['in_app'],configuration:{chartSymbolId:symbol.id,technical:JSON.stringify(armed.spec),once:true}};
        const rule=await api.createAlert(payload);
        const expired=await api.createAlert({symbol:symbol.name,name:'Expired',metric:'price',operator:'gte',threshold:1,enabled:true,cooldownMinutes:0,configuration:{chartSymbolId:symbol.id,once:false,expiresAt:new Date(clock-1000).toISOString()}});
        rows.push({time:initial,closeTime:initial+step,open:99,high:103,low:98,close:102,volume:20,closed:true});clock+=step;
        await evaluateBrowserTechnicalAlerts(new AbortController().signal,()=>deliveries++);
        clock+=11000;await evaluateBrowserTechnicalAlerts(new AbortController().signal,()=>deliveries++);
        const workbench=await api.getWorkbench(),events=(await api.listEvents('alert_triggered',false)).items;
        return {deliveries,remaining:workbench.alerts.map(row=>({id:row.id,enabled:row.enabled})),expired:expired.id,triggered:events.map(event=>event.entityId),rule:rule.id};
      }finally{Date.now=originalNow}
    `)
    assert.equal(result.deliveries,1);assert.deepEqual(result.triggered,[result.rule])
    assert.deepEqual(result.remaining,[{id:result.expired,enabled:false}])
  }finally{await page.close()}
})

test('mixed technical alerts share market reads and only poll due rules',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {evaluateBrowserTechnicalAlerts}=await import('/src/modules/research/browserTechnicalAlerts.ts');
      const {researchTransaction,researchPut}=await import('/src/modules/personal/browserResearchStore.ts');
      await researchTransaction('readwrite',async tx=>{
        for(const [i,timeframe] of ['1h','1h','1h','1s'].entries()){
          const spec={version:1,kind:'conditions',combine:'all',timeframe,conditions:[{left:'close',right:'number',value:100,operator:'gt'}]};
          await researchPut(tx,'alerts',{id:String(i),version:1,enabled:true,configuration:{chartSymbolId:'TEST',technical:JSON.stringify(spec)}});
        }
      });
      const now=Date.now,initial=now(),calls=[],samples=[];
      chartApi.replayBars=async q=>{calls.push(q.timeframe);return {bars:[]}};
      try{
        for(const second of [0,1,9,10]){
          Date.now=()=>initial+second*1000;
          await evaluateBrowserTechnicalAlerts(new AbortController().signal,()=>{});
          samples.push(calls.splice(0).sort());
        }
        return samples;
      }finally{Date.now=now}
    `)
    assert.deepEqual(result,[['1h','1s'],['1s'],['1s'],['1h','1s']])
  }finally{await page.close()}
})

test('second technical alerts process consecutive closes before the ordinary polling interval',browser,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {computeBrowserTechnical}=await import('/src/modules/chartWorkspace/browserTechnical.ts');
      const {armTechnicalSpec}=await import('/src/modules/chartWorkspace/technicalAlertRules.ts');
      const {evaluateBrowserTechnicalAlerts}=await import('/src/modules/research/browserTechnicalAlerts.ts');
      const {createBrowserResearchApi}=await import('/src/modules/research/browserResearch.ts');
      const api=createBrowserResearchApi({}),originalNow=Date.now,step=1000,initial=Math.floor(originalNow()/step)*step-10000;
      let clock=initial,deliveries=0;Date.now=()=>clock;
      const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'Test',exchange:'binance',market:'spot',currency:'USDT',timeframes:['1s'],timezone:'Etc/UTC',metadata:{mintick:.01}};
      const candle=(time,close)=>({time,closeTime:time+step,open:close,high:close+1,low:close-1,close,volume:2,closed:true}),rows=[candle(initial-2000,101),candle(initial-1000,99)];
      chartApi.replayBars=async query=>{const bars=rows.filter(bar=>(query.start==null||bar.time>=query.start)&&bar.closeTime<=query.end);return {symbol,timeframe:'1s',source:'fixture:seconds',bars:query.start==null?bars.slice(-query.limit):bars.slice(0,query.limit)}};
      chartApi.previewTechnical=(id,spec,signal)=>computeBrowserTechnical(id,spec,{signal,adopt:true});
      try{
        const armed=await armTechnicalSpec({version:1,kind:'conditions',combine:'all',timeframe:'1s',initial_bars:2,conditions:[{left:'close',right:'number',value:100,operator:'crosses_above'}]},[symbol.id]);
        const rule=await api.createAlert({symbol:symbol.name,name:'Each second',metric:'chart_technical',operator:'gte',threshold:1,enabled:true,cooldownMinutes:0,notificationChannels:['in_app'],configuration:{chartSymbolId:symbol.id,technical:JSON.stringify(armed.spec),once:false}});
        for(const close of [102,99,102]){
          rows.push(candle(clock,close));clock+=step;
          await evaluateBrowserTechnicalAlerts(new AbortController().signal,()=>deliveries++);
          await evaluateBrowserTechnicalAlerts(new AbortController().signal,()=>deliveries++);
        }
        const events=(await api.listEvents('alert_triggered',false)).items.filter(event=>event.entityId===rule.id);
        return {deliveries,events:events.map(event=>({id:event.id,time:event.payload.sourceEvent.time})),through:clock,initial};
      }finally{Date.now=originalNow}
    `)
    assert.equal(result.deliveries,2);assert.equal(result.events.length,2);assert.equal(new Set(result.events.map(event=>event.id)).size,2)
    assert.deepEqual(result.events.map(event=>event.time).sort(),[result.initial+1000,result.initial+3000])
  }finally{await page.close()}
})
