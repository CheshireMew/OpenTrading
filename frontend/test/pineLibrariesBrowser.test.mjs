import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'

let session
after(async()=>{await session?.close()})
const options={timeout:45000,skip:process.env.OPENTRADING_TEST_COLLECT==='1'||!process.env.OPENTRADING_TEST_BROWSER}

test('saved libraries run in the real tester and remain versioned in its stored request',options,async()=>{
  session??=await browserSession()
  const page=await session.page(await session.context())
  session.respond('/api/v1/chart-workspace/bars', request =>
    page.evaluate(`return await (await window.fetch(input.url,{signal:new AbortController().signal})).json()`, {url:request.url}))
  try{
    const result=await page.evaluate(`
      const {createApp,nextTick}=await import('/test/helpers/vuePage.ts');
      const {default:i18n}=await import('/src/i18n/index.ts');i18n.global.locale.value='en';
      const {createPineDocuments}=await import('/src/modules/chartWorkspace/pineDocuments.ts');
      const {default:Tester}=await import('/src/components/chartWorkspace/StrategyTester.vue');
      const {browserPineRuns:pine}=await import('/src/modules/chartWorkspace/browserPineRuns.ts');
      const errors=[],names=['Numbers','Demo/Numbers/1','Strategy'];
      const docs=createPineDocuments({requestName:async()=>names.shift(),openEditor(){},onError:error=>errors.push(String(error))});
      await docs.initialize([]);docs.newScript();
      const library='//@version=6\\nlibrary("Numbers")\\nexport scale(float value)=>value*2.0\\nplot(close,"Do not import demonstration plots")';
      docs.source.value=library;const savedLibrary=await docs.saveScript(false);
      docs.newScript();
      docs.source.value='//@version=6\\nstrategy("Library tester",initial_capital=1000)\\nimport Demo/Numbers/1 as n\\nif bar_index==0 and n.scale(close)==200\\n    strategy.entry("L",strategy.long,qty=1)\\nif bar_index==2\\n    strategy.close("L")';
      const savedScript=await docs.saveScript(false);
      const start=Date.UTC(2026,0,5),day=86400000;
      const symbol={id:'binance:spot:TESTUSD',symbol:'TESTUSD',name:'Test',exchange:'binance',market:'spot',currency:'USD',timezone:'Etc/UTC',session:'24x7',metadata:{mintick:.01,pointvalue:1,mincontract:1},timeframes:['1d']};
      const bars=[100,100,110,120].map((price,index)=>({time:start+index*day,closeTime:start+(index+1)*day,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true}));
      const original=fetch;window.fetch=async(url,init)=>String(url).includes('/chart-workspace/bars?')?new Response(JSON.stringify({symbol,timeframe:'1d',source:'fixture',bars:bars.filter(bar=>bar.time>=Number(new URL(url,location.origin).searchParams.get('start')))})):original(url,init);
      const app=createApp(Tester,{symbol,timeframe:'1d',script:savedScript,scripts:docs.scripts.value,dark:false}).use(i18n);app.mount('#app');
      const wait=async predicate=>{const end=performance.now()+8000;while(!predicate()){if(performance.now()>end)throw new Error(document.body.textContent);await new Promise(requestAnimationFrame)}await nextTick()};
      try{
        await wait(()=>!document.querySelector('.tester-controls button').disabled);
        const local=value=>new Date(value-new Date(value).getTimezoneOffset()*60000).toISOString().slice(0,16);
        const dates=document.querySelectorAll('input[type="datetime-local"]');dates[0].value=local(start);dates[0].dispatchEvent(new Event('input',{bubbles:true}));dates[1].value=local(start+4*day);dates[1].dispatchEvent(new Event('input',{bubbles:true}));await nextTick();
        document.querySelector('.tester-controls button').click();
        await wait(()=>document.querySelector('.run-status')?.textContent.includes('Completed')||document.querySelector('.run-status')?.textContent.includes('Failed'));
        const run=await pine.getRun(app._instance.setupState.selectedId);
        return {errors,libraryId:savedLibrary.data.library_id,status:run.status,error:run.error,profit:run.summary.netprofit,source:run.request.libraries['Demo/Numbers/1'],libraries:run.provenance.libraries};
      }finally{app.unmount();docs.dispose()}
    `)
    assert.deepEqual(result.errors,[]);assert.equal(result.libraryId,'Demo/Numbers/1')
    assert.equal(result.status,'completed',result.error);assert.equal(result.profit,20)
    assert.ok(result.source.includes('export scale'));assert.equal(result.libraries[0].id,'Demo/Numbers/1')
  }finally{await page.close()}
})

test('layout library snapshots survive changes to saved documents in real chart workers',options,async()=>{
  session??=await browserSession()
  const page=await session.page(await session.context())
  try{
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts');
      const {markScript}=await import('/src/modules/chartWorkspace/persistence.ts');
      const {statePersistenceHandlers}=await import('/test/helpers/pinePage.ts');
      const library='//@version=6\\nlibrary("Values")\\nexport value()=>2';
      let saved=await chartApi.save('scripts','library-layout',{name:'Values',data:{source:library,library_id:'Demo/Values/1'},expected_version:0});
      const code='//@version=6\\nindicator("Library layout")\\nimport Demo/Values/1 as v\\nplot(v.value(),"value")';
      const symbol={id:'binance:spot:TESTUSD',symbol:'TESTUSD',name:'Test',exchange:'binance',market:'spot',currency:'USD',timezone:'Etc/UTC',session:'24x7',metadata:{mintick:.01,pointvalue:1,mincontract:1},timeframes:['1d']};
      const engine=new OpenTradingPineEngine(()=>[symbol]),prepared=await engine.prepare(code,'layout-library');
      const handle={id:'layout-library',source:code,title:'Library layout',inputValues:()=>({}),propValues:()=>({}),visible:true};
      const chart={indicators:()=>[handle]};markScript(chart,handle.id,'saved-script',1);
      const handler=statePersistenceHandlers('cell').find(item=>item.key==='opentrading.pine');
      const snapshot=handler.serialize({chart});
      saved=await chartApi.save('scripts','library-layout',{name:'Values',data:{source:library.replace('2','99'),library_id:'Demo/Values/1'},expected_version:saved.version});
      const incoming={...snapshot[0],id:'restored-layout-library'};let restored;
      handler.restore([incoming],{chart:{indicators:()=>[]},addIndicator:item=>{restored=item}});
      const next=await engine.prepare(restored.script,restored.id);
      const start=Date.UTC(2026,0,5),bars=Array.from({length:3},(_,index)=>({time:start+index*86400000,open:100,high:101,low:99,close:100,volume:1}));
      let execution;try{
        const model=await new Promise((resolve,reject)=>{execution=engine.execute({prepared:next,bars,market:{symbol:'OPENTRADING:'+symbol.id,timeframe:'D',symbolInfo:{...symbol.metadata,currency:'USD',timezone:'Etc/UTC',session:'24x7'}},mode:'static'},{onModel:resolve,onError:reject})});
        return {captured:snapshot[0].libraries['Demo/Values/1'],changed:saved.data.source,value:model.series.find(series=>series.title==='value').points.at(-1).value};
      }finally{execution?.stop();engine.terminate()}
    `)
    assert.ok(result.captured.includes('()=>2'));assert.ok(result.changed.includes('()=>99'));assert.equal(result.value,2)
  }finally{await page.close()}
})
