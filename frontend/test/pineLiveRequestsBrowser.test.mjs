import fs from 'node:fs/promises'
import assert from 'node:assert/strict'
import test from 'node:test'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'

test('returning to the window keeps the minute-based EMA indicator running without missing-data errors',{
  timeout:45_000,skip:!process.env.OPENTRADING_TEST_BROWSER,
},async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:30_000})
  t.after(async()=>{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()})
  assert.deepEqual(await mountWorkspace(page),[])
  const source=await fs.readFile(new URL('../../strategies/pine/btc_ema20_5m_close_trigger_momentum.pine',import.meta.url),'utf8')
  const result=await page.evaluate(`
    const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
    const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts');
    const original=OpenTradingPineEngine.prototype.execute;let executions=0;
    OpenTradingPineEngine.prototype.execute=function(...args){executions++;return original.apply(this,args)};
    const originalBars=chartApi.bars;
    chartApi.bars=async query=>{
      if(query.timeframe!=='1m')return originalBars(query);
      const end=Math.min(query.end??Date.now(),Date.now()),first=query.start??Math.floor(end/60000)*60000-(query.limit-1)*60000;
      return {symbol:catalog[0],timeframe:'1m',bars:Array.from({length:Math.max(0,Math.min(query.limit,Math.floor((end-first)/60000)+1))},(_,i)=>({
        time:first+i*60000,closeTime:first+(i+1)*60000,open:100,high:102,low:99,close:101,volume:20,closed:first+(i+1)*60000<=Date.now()}))};
    };
    await setup.chart.setPeriod('5');const chart=workspace.active.chart;await chart.historyComplete();
    const runs=[],failures=[],began=performance.now();chart.on('script:run',event=>runs.push({cause:event.cause,first:event.first}));
    const handle=chart.addIndicator(input,{language:'pine'});handle.on('error',({error})=>failures.push(error.message));
    await new Promise((resolve,reject)=>{handle.on('ready',resolve);handle.on('error',({error})=>reject(error))});
    const initialMs=Math.round(performance.now()-began),firstExecutions=executions;
    const visibility=hidden=>{Object.defineProperty(document,'hidden',{configurable:true,value:hidden});Object.defineProperty(document,'visibilityState',{configurable:true,value:hidden?'hidden':'visible'});document.dispatchEvent(new Event('visibilitychange'))};
    for(let pass=0;pass<2;pass++){
      visibility(true);await new Promise(resolve=>setTimeout(resolve,100));visibility(false);
      await new Promise(resolve=>setTimeout(resolve,2400));
    }
    return {initialMs,firstExecutions,executions,runs,failures,same:chart.indicators().includes(handle),errors};
  `,source)
  assert.equal(result.firstExecutions,1);assert.equal(result.executions,1);assert.equal(result.same,true)
  assert.deepEqual(result.failures,[]);assert.deepEqual(result.errors,[])
  assert.equal(result.runs.filter(run=>run.first).length,1)
  // Visibility alone need not recalculate unchanged candles. Actual incoming
  // bars are exercised by the next test; reopening must retain the first run.
  t.diagnostic(`Initial 1000-bar EMA calculation: ${result.initialMs} ms; two visibility returns reused the session`)
})

test('the real worker receives every candle when several bars arrive after a background gap',{
  timeout:30_000,skip:!process.env.OPENTRADING_TEST_BROWSER,
},async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:20_000})
  t.after(async()=>{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()})
  assert.deepEqual(await mountWorkspace(page),[])
  const result=await page.evaluate(`
    const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts');
    const engine=new OpenTradingPineEngine(()=>catalog),start=Math.floor(Date.now()/300000)*300000-12*300000;
    const make=index=>({time:start+index*300000,open:100+index,high:102+index,low:99+index,close:101+index,volume:1,closed:true});
    let bars=Array.from({length:3},(_,index)=>make(index)),deliver,fail,session;
    const prepared=await engine.prepare(['//@version=6','indicator("Catch up")','var float total=0','total+=close','plot(total,"Total")'].join(String.fromCharCode(10)),'catch-up');
    const models=[],failures=[];
    const next=()=>new Promise((resolve,reject)=>{deliver=resolve;fail=reject});
    const read=model=>model.series.find(series=>series.title==='Total').points.at(-1).value;
    let pending=next();
    try{
      session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol:'opentrading:'+catalog[0].id,timeframe:'5',symbolInfo:catalog[0].metadata},mode:'live'},
        {onModel:model=>{const points=model.series.find(series=>series.title==='Total').points;models.push(read(model));if(points.at(-1).time===bars.at(-1).time)deliver(model)},onError:error=>{failures.push(error.message);fail(error)}});
      const initial=read(await pending);await new Promise(resolve=>setTimeout(resolve,25));
      pending=next();bars=Array.from({length:8},(_,index)=>make(index));session.notifyBars();
      const caughtUp=read(await pending);await new Promise(resolve=>setTimeout(resolve,25));
      pending=next();bars[7]={...bars[7],close:120};session.notifyBars();
      const tick=read(await pending);await new Promise(resolve=>setTimeout(resolve,25));
      pending=next();bars[6]={...bars[6],close:140};session.notifyBars();
      const corrected=read(await pending);
      return {initial,caughtUp,tick,corrected,models,failures};
    }finally{session?.stop();engine.terminate()}
  `)
  assert.equal(result.initial,306);assert.equal(result.caughtUp,836);assert.equal(result.tick,848)
  assert.equal(result.corrected,881)
  assert.deepEqual(result.failures,[])
})
