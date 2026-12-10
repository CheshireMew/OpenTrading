import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'

let session
const browser = async () => session ??= await browserSession()
after(async () => { await session?.close() })
// History now loads in the real Worker. Keep each test's synthetic fetch
// responses at the network boundary rather than relying on the main realm.
async function fixturePage(instance, context) {
  const page = await instance.page(context)
  for (const route of ['/api/v1/chart-workspace/bars','/api/v1/chart-workspace/replay/bars'])
    instance.respond(route, request => page.evaluate(`return await (await window.fetch(input.url,{signal:new AbortController().signal})).json()`, {url:request.url}))
  return page
}
const options = { timeout: 45_000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER }
const prepare = `
  const { createApp, nextTick } = await import('/test/helpers/vuePage.ts');
  const { default: i18n } = await import('/src/i18n/index.ts'); i18n.global.locale.value = 'en';
  const { default: Tester } = await import('/src/components/chartWorkspace/StrategyTester.vue');
  window.waitFor = async predicate => { const deadline = performance.now() + 8000; while (!await predicate()) {
    if (performance.now() > deadline) throw new Error('Pine consumer did not settle: ' + document.body.textContent);
    await new Promise(requestAnimationFrame) } await nextTick() };
  window.mount = () => { const app = createApp(Tester, { timeframe: '1m', dark: false }).use(i18n); app.mount('#app'); return app };
`;
const request = { script_id: 'progress', script_version: 1, script_source: '//@version=6\nstrategy("Progress")\nplot(close)',
  symbol: 'binance:spot:BTCUSDT', timeframe: '1m', start: Date.UTC(2026, 0, 1), end: Date.UTC(2026, 0, 1) + 4001 * 60000, inputs: {}, props: {} }

test('the real browser strategy worker honors daily trading-calendar coverage',options,async()=>{
  const instance=await browser(),page=await fixturePage(instance,await instance.context())
  try{
    const result=await page.evaluate(`
      const pine=(await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      const stamp=day=>Date.UTC(2024,0,day),days=[5,8,9,10];
      const symbol={id:'fx:FX:EUR/USD',symbol:'EUR/USD',name:'EUR/USD',exchange:'FX',market:'fx',currency:'USD',timezone:'Etc/UTC',session:'regular',timeframes:['1d'],metadata:{mintick:.0001,pointvalue:1}};
      const bars=days.map((day,i)=>({time:stamp(day),closeTime:stamp(day+1),open:100+i,high:102+i,low:99+i,close:101+i,volume:1,closed:true}));
      let invalid=false;const endpoints=[];
      window.fetch=async url=>{const address=new URL(url,location.origin),cursor=Number(address.searchParams.get('start'));endpoints.push(address.pathname);return new Response(JSON.stringify({symbol,timeframe:'1d',source:'fixture',bars:bars.filter(bar=>bar.time>=cursor),...address.pathname.includes('/replay/')?{replay_coverage:{complete:!invalid,non_trading_ranges:[{start:stamp(6),end:stamp(8)}]}}:{}}))};
      const request={script_id:'daily',script_version:1,script_source:'//@version=6\\nstrategy("Daily",initial_capital=10000)\\nif bar_index==0\\n    strategy.entry("L",strategy.long,qty=1)\\nif bar_index==2\\n    strategy.close("L")',symbol:symbol.id,timeframe:'1d',start:stamp(5),end:stamp(11),inputs:{},props:{}};
      const run=async()=>{const item=await pine.run(request);let report;const deadline=Date.now()+10000;do{report=await pine.getRun(item.id);if(Date.now()>deadline)throw Error('Daily run timed out');if(['queued','loading','running'].includes(report.status))await new Promise(resolve=>setTimeout(resolve,10))}while(['queued','loading','running'].includes(report.status));return report};
      const completed=await run();invalid=true;const rejected=await run();return {status:completed.status,error:completed.error,trades:completed.summary?.analysis?.all?.trades,profit:completed.summary?.netprofit,rejected:rejected.status,rejection:rejected.error,verified:endpoints.includes('/api/v1/chart-workspace/replay/bars')};
    `)
    assert.equal(result.status,'completed',result.error);assert.equal(result.trades,1);assert.equal(result.profit,2);assert.equal(result.verified,true)
    assert.equal(result.rejected,'failed');assert.match(result.rejection,/gap|calendar/)
  }finally{await page.close()}
})

test('the browser Pine worker honors the close execution property with actual prices and bar indices',options,async()=>{
  const instance=await browser(),page=await fixturePage(instance,await instance.context())
  try{
    const result=await page.evaluate(`
      const pine=(await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      const symbol={id:input.symbol,symbol:'BTCUSDT',name:'BTC',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',metadata:{mintick:.01,pointvalue:1,mincontract:1},timeframes:['1m']};
      const values=[[100,112,90,110],[120,135,115,130],[140,145,137,140]],bars=values.map(([open,high,low,close],i)=>({time:input.start+i*60000,closeTime:input.start+(i+1)*60000,open,high,low,close,volume:1,closed:true}));
      window.fetch=async url=>{const cursor=Number(new URL(url,location.origin).searchParams.get('start'));return new Response(JSON.stringify({symbol,timeframe:'1m',source:'fixture',bars:bars.filter(bar=>bar.time>=cursor)}))};
      const results=[];
      for(const onClose of [false,true]){
        const run=await pine.run({...input,end:input.start+3*60000,props:{process_orders_on_close:onClose},script_source:'//@version=6\\nstrategy("Closing property",initial_capital=10000)\\nif bar_index==0\\n    strategy.entry("L",strategy.long,qty=1)\\nif bar_index==1\\n    strategy.close("L")'});
        let current;const deadline=Date.now()+10000;
        do{current=await pine.getRun(run.id);if(Date.now()>deadline)throw Error('Closing worker timed out');if(['queued','loading','running'].includes(current.status))await new Promise(resolve=>setTimeout(resolve,10))}while(['queued','loading','running'].includes(current.status));
        if(current.status!=='completed')throw Error(current.error);const trade=(await pine.records(run.id,'trades')).items[0];
        results.push({entry:trade.entry_price,exit:trade.exit_price,entryBar:trade.entry_bar_index,exitBar:trade.exit_bar_index,entryTime:trade.entry_time,exitTime:trade.exit_time,adapter:current.provenance.adapter});
      }
      return results;
    `,request)
    assert.deepEqual(result,[{entry:120,exit:140,entryBar:1,exitBar:2,entryTime:request.start+60000,exitTime:request.start+120000,adapter:'opentrading-27'},
      {entry:110,exit:130,entryBar:0,exitBar:1,entryTime:request.start+60000,exitTime:request.start+120000,adapter:'opentrading-27'}])
  }finally{await page.close()}
})

test('the browser Pine worker applies OCA cancellation and records the extended adapter',options,async()=>{
  const instance=await browser(),page=await fixturePage(instance,await instance.context())
  try{
    const result=await page.evaluate(`
      const pine=(await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      const request={...input,end:input.start+3*60000,script_source:'//@version=6\\nstrategy("OCA",initial_capital=10000)\\nif bar_index==0\\n    strategy.order("sell",strategy.short,qty=1,stop=95,oca_name="entry",oca_type=strategy.oca.cancel)\\n    strategy.order("buy",strategy.long,qty=1,stop=105,oca_name="entry",oca_type=strategy.oca.cancel)'};
      const symbol={id:request.symbol,symbol:'BTCUSDT',name:'BTC',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',metadata:{mintick:.01,pointvalue:1,mincontract:1},timeframes:['1m']};
      const bars=Array.from({length:3},(_,i)=>({time:request.start+i*60000,closeTime:request.start+(i+1)*60000,open:100,high:106,low:94,close:100,volume:1,closed:true}));
      window.fetch=async url=>{const cursor=Number(new URL(url,location.origin).searchParams.get('start'));return new Response(JSON.stringify({symbol,timeframe:'1m',source:'fixture',bars:bars.filter(bar=>bar.time>=cursor)}))};
      const run=await pine.run(request);let current;const deadline=Date.now()+10000;
      do{current=await pine.getRun(run.id);if(Date.now()>deadline)throw Error('OCA worker timed out');if(['queued','loading','running'].includes(current.status))await new Promise(resolve=>setTimeout(resolve,10))}while(['queued','loading','running'].includes(current.status));
      return {status:current.status,error:current.error,size:current.summary.position_size,adapter:current.provenance.adapter};
    `,request)
    assert.equal(result.status,'completed',result.error);assert.equal(result.size,1);assert.equal(result.adapter,'opentrading-27')
  }finally{await page.close()}
})

test('the tester account-currency control reaches the real browser worker and applies historical FX',options,async()=>{
  const instance=await browser(),page=await fixturePage(instance,await instance.context())
  const start=Date.UTC(2026,0,5),day=86400000
  instance.respond('/api/v1/chart-workspace/currency-rates',{from_currency:'USDT',to_currency:'EUR',rates:[.5,.8,.9,1].map((rate,index)=>({time:start+index*day,rate})),
    sources:[{symbol:'EUR/USD',provider:'fixture',snapshot_hash:'browser-fx',coverage:'complete'}],nominal_currencies:['USDT']})
  try{
    const result=await page.evaluate(`
      ${prepare}
      const pine=(await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      const source='//@version=6\\nstrategy("FX UI",initial_capital=1000,commission_type=strategy.commission.percent,commission_value=1)\\nif bar_index==0\\n    strategy.entry("L",strategy.long,qty=1)\\nif bar_index==2\\n    strategy.close("L")';
      const symbol={id:input.symbol,symbol:'BTCUSDT',name:'BTC',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',metadata:{mintick:.01,pointvalue:1,mincontract:.00001},timeframes:['1d']};
      const start=Date.UTC(2026,0,5),day=86400000,prices=[100,100,110,120];
      const bars=prices.map((price,index)=>({time:start+index*day,closeTime:start+(index+1)*day,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true}));
      const original=window.fetch;
      window.fetch=async(url,init)=>{
        if(String(url).includes('/chart-workspace/bars?')){const cursor=Number(new URL(url,location.origin).searchParams.get('start'));return new Response(JSON.stringify({symbol,timeframe:'1d',source:'fixture',bars:bars.filter(bar=>bar.time>=cursor)}))}
        return original(url,init);
      };
      const app=createApp(Tester,{symbol,timeframe:'1d',script:{id:'fx-ui',name:'FX UI',version:1,data:{source},updated_at:Date.now()},dark:false}).use(i18n);app.mount('#app');
      try{
        await waitFor(()=>!document.querySelector('.tester-controls button').disabled);
        const local=value=>new Date(value-new Date(value).getTimezoneOffset()*60000).toISOString().slice(0,16);
        const dates=document.querySelectorAll('.tester-controls input');[start,start+4*day].forEach((value,index)=>{dates[index].value=local(value);dates[index].dispatchEvent(new Event('input',{bubbles:true}))});
        const select=[...document.querySelectorAll('.tester-properties label')].find(label=>label.textContent.startsWith('Account currency')).querySelector('select');
        select.value='EUR';select.dispatchEvent(new Event('change',{bubbles:true}));await nextTick();
        document.querySelector('.tester-controls button').click();
        await waitFor(()=>document.querySelector('.run-status')?.textContent.includes('Completed')||document.querySelector('.run-status')?.textContent.includes('Failed'));
        const state=app._instance.setupState,run=await pine.getRun(state.selectedId);
        return {status:run.status,error:run.error,currency:run.request.props.currency,account:run.summary.account_currency,profit:run.summary.netprofit,commission:run.summary.commission,
          source:run.provenance.currency_conversion.sources[0].snapshot_hash,assumptions:run.provenance.currency_conversion.nominal_currencies};
      }finally{app.unmount()}
    `,request)
    assert.equal(result.status,'completed',result.error);assert.equal(result.currency,'EUR');assert.equal(result.account,'EUR')
    assert.ok(Math.abs(result.profit-18)<1e-8);assert.ok(Math.abs(result.commission-2)<1e-8)
    assert.equal(result.source,'browser-fx');assert.deepEqual(result.assumptions,['USDT'])
  }finally{await page.close()}
})

test('browser Pine freezes financial, economic and corporate series and reports their sources',options,async()=>{
  const instance=await browser(),page=await fixturePage(instance,await instance.context()),start=Date.UTC(2026,0,5),day=86400000
  instance.respond('/api/v1/chart-workspace/pine-data',req=>{
    const query=new URL(req.url,'http://test').searchParams,kind=query.get('kind'),field=query.get('field')
    const value=index=>kind==='financial'?100*(index+1):kind==='economic'?4+index:kind==='dividends'?.25+index*.01:kind==='earnings'?(field==='earnings_actual'?2+index*.2:1.8+index*.2):field==='splits_numerator'?4:1
    return {kind,symbol:query.get('symbol'),field,period:query.get('period'),currency:['financial','dividends','earnings'].includes(kind)?'USD':'',unit:'fixture',
      points:[{time:start,value:value(0)},{time:start+2*day,value:value(1)}],
      sources:[{provider:'fixture',symbol:'test',url:'https://example.test',snapshot_hash:'browser-external'}],warnings:['External data source test.']}
  })
  try{
    const result=await page.evaluate(`
      const pine=(await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      const start=Date.UTC(2026,0,5),day=86400000;
      const symbol={id:input.symbol,symbol:'BTCUSDT',name:'BTC',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',metadata:{mintick:.01,pointvalue:1,mincontract:1},timeframes:['1d']};
      const bars=[100,100,110,120].map((price,index)=>({time:start+index*day,closeTime:start+(index+1)*day,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true}));
      const original=fetch;
      window.fetch=async(url,init)=>String(url).includes('/chart-workspace/bars?')?new Response(JSON.stringify({symbol,timeframe:'1d',source:'fixture',bars:bars.filter(bar=>bar.time>=Number(new URL(url,location.origin).searchParams.get('start')))})):original(url,init);
      const source='//@version=6\\nstrategy("External")\\nr=request.financial("NASDAQ:AAPL","TOTAL_REVENUE","FQ")\\nu=request.economic("US","UR",gaps=barmerge.gaps_on)\\nd=request.dividends("NASDAQ:AAPL",dividends.gross,gaps=barmerge.gaps_on)\\nn=request.splits("NASDAQ:AAPL",splits.numerator)\\nb=request.splits("NASDAQ:AAPL",splits.denominator)\\na=request.earnings("NASDAQ:AAPL",earnings.actual,gaps=barmerge.gaps_on)\\ne=request.earnings("NASDAQ:AAPL",earnings.estimate)\\nif bar_index==0 and r==100 and u==4 and d==0.25 and n/b==4 and a==2 and e==1.8\\n    strategy.entry("L",strategy.long,qty=1)\\nif bar_index==2 and r==200 and u==5 and d==0.26 and a==2.2 and e==2\\n    strategy.close("L")';
      const run=await pine.run({...input,script_source:source,timeframe:'1d',start,end:start+4*day});
      const deadline=performance.now()+8000;let current;
      do{current=await pine.getRun(run.id);if(performance.now()>deadline)throw new Error('External worker did not settle');if(!['completed','failed'].includes(current.status))await new Promise(resolve=>setTimeout(resolve,20))}while(!['completed','failed'].includes(current.status));
      return {status:current.status,error:current.error,profit:current.summary.netprofit,sources:current.provenance.external_data?.map(row=>row.sources[0].snapshot_hash)};
    `,request)
    assert.equal(result.status,'completed',result.error);assert.equal(result.profit,20)
    assert.deepEqual(result.sources,Array(7).fill('browser-external'))
  }finally{await page.close()}
})

test('browser Pine evaluates Seeds expressions in the source EOD context and stores provenance',options,async()=>{
  const instance=await browser(),page=await fixturePage(instance,await instance.context()),start=Date.UTC(2026,0,5),day=86400000
  instance.respond('/api/v1/chart-workspace/pine-seeds',{source:'seed_test_metrics',symbol:'SCORE',metadata:{currency:'',mintick:.1,pricescale:10,pointvalue:1,timezone:'Etc/UTC',session:'24x7',type:'economic'},
    bars:[[-2,2],[-1,4],[0,6],[1,8],[3,10]].map(([offset,value])=>({time:start+offset*day,closeTime:start+(offset+1)*day,open:value,high:value,low:value,close:value,volume:0,closed:true})),
    sources:[{provider:'fixture',snapshot_hash:'browser-seeds'}],warnings:[]})
  try{
    const result=await page.evaluate(`
      const pine=(await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      const start=Date.UTC(2026,0,5),day=86400000;
      const symbol={id:input.symbol,symbol:'BTCUSDT',name:'BTC',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',metadata:{mintick:.01,pointvalue:1,mincontract:1},timeframes:['1d']};
      const bars=[100,100,110,120,130].map((price,index)=>({time:start+index*day,closeTime:start+(index+1)*day,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true}));
      const original=fetch;
      window.fetch=async(url,init)=>String(url).includes('/chart-workspace/bars?')?new Response(JSON.stringify({symbol,timeframe:'1d',source:'fixture',bars:bars.filter(bar=>bar.time>=Number(new URL(url,location.origin).searchParams.get('start')))})):original(url,init);
      const source='//@version=6\\nstrategy("Seeds")\\nlength=input.int(2,"Length")\\nf()=>\\n    request.seed(source="seed_test_metrics",symbol="SCORE",expression=ta.sma(close,length))\\ns=f()\\nif bar_index==0 and s==4\\n    strategy.entry("L",strategy.long,qty=1)\\nif bar_index==2 and not na(s)\\n    strategy.close("L")\\nif bar_index==3 and s==8\\n    strategy.close("L")';
      const run=await pine.run({...input,script_source:source,timeframe:'1d',start,end:start+5*day,inputs:{length:3}});
      const deadline=performance.now()+8000;let current;
      do{current=await pine.getRun(run.id);if(performance.now()>deadline)throw new Error('Seeds worker did not settle');if(!['completed','failed'].includes(current.status))await new Promise(resolve=>setTimeout(resolve,20))}while(!['completed','failed'].includes(current.status));
      return {status:current.status,error:current.error,profit:current.summary.netprofit,seed:current.provenance.seeds?.[0]};
    `,request)
    assert.equal(result.status,'completed',result.error);assert.equal(result.profit,30)
    assert.equal(result.seed.sources[0].snapshot_hash,'browser-seeds');assert.equal(result.seed.bars,5)
  }finally{await page.close()}
})

test('browser Pine refuses missing first, middle and last candles before running a strategy', options, async () => {
  const instance = await browser(), page = await fixturePage(instance,await instance.context())
  try {
    const results = await page.evaluate(`
      const pine = (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      const request = { ...input, end: input.start + 10 * 60000 };
      const symbol = { id: input.symbol, symbol: 'BTCUSDT', name: 'BTC/USDT', exchange: 'binance', market: 'spot', currency: 'USDT', timezone: 'Etc/UTC', session: '24x7', metadata: {}, timeframes: ['1m'] };
      const bars = Array.from({ length: 10 }, (_, i) => ({ time: request.start + i * 60000, closeTime: request.start + (i + 1) * 60000,
        open: 100, high: 101, low: 99, close: 100, volume: 1, closed: true }));
      const results = [];
      for (const missing of [0, 5, 9]) {
        window.fetch = async url => { const start = Number(new URL(url, location.origin).searchParams.get('start'));
          return new Response(JSON.stringify({ symbol, timeframe: '1m', source: 'gap-fixture', bars: bars.filter((bar, i) => i !== missing && bar.time >= start) })); };
        const run = await pine.run(request);
        const deadline = performance.now() + 8000;
        let current;
        do { current = await pine.getRun(run.id); if (performance.now() > deadline) throw new Error('Gap check did not settle');
          if (['queued', 'loading', 'running'].includes(current.status)) await new Promise(resolve => setTimeout(resolve, 10));
        } while (['queued', 'loading', 'running'].includes(current.status));
        results.push({ status: current.status, error: current.error, summary: current.summary, equity: (await pine.records(run.id, 'equity', 0, 10)).total });
      }
      return results;
    `, request)
    for (const result of results) {
      assert.equal(result.status, 'failed')
      assert.match(result.error, /gap|incomplete/)
      assert.deepEqual(result.summary, {})
      assert.equal(result.equity, 0)
    }
  } finally { await page.close() }
})

test('Pine admission releases failed writes and remote cancellation releases the actual owner', options, async () => {
  const instance = await browser(), context = await instance.context(), page = await instance.page(context), other = await instance.page(context)
  try {
    const result = await page.evaluate(`
      window.pine = (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      window.owned = [];
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(...args) { if (this.name === 'pine-runs') throw new DOMException('Quota', 'QuotaExceededError'); return original.apply(this, args) };
      let rejected = false; try { await pine.run(input) } catch { rejected = true } finally { IDBObjectStore.prototype.put = original }
      window.fetch = async () => new Response('Controlled history failure', { status: 503 });
      const failed = await pine.run(input);
      const deadline = performance.now() + 5000;
      while ((await pine.getRun(failed.id)).status !== 'failed') { if (performance.now() > deadline) throw new Error('History failure did not terminate'); await new Promise(resolve => setTimeout(resolve, 0)) }
      await navigator.locks.request('pine-run:' + failed.id, () => {});
      window.fetch = (_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError'))));
      owned = (await Promise.all([pine.run(input), pine.run(input)])).map(run => run.id);
      let third = false; try { await pine.run(input) } catch { third = true }
      return { rejected, accepted: owned.length, third, id: owned[0] };
    `, request)
    assert.deepEqual({ ...result, id: undefined }, { rejected: true, accepted: 2, third: true, id: undefined })
    const cancelled = await other.evaluate(`return (await (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns.cancel(input)).status;`, result.id)
    assert.equal(cancelled, 'cancelled')
    const replacement = await page.evaluate(`const run = await pine.run(input); owned.push(run.id); return run.status;`, request)
    assert.equal(replacement, 'loading')
  } finally {
    await page.evaluate(`await Promise.allSettled((window.owned ?? []).map(id => window.pine.cancel(id)));`)
    await page.close(); await other.close()
  }
})

test('browser tester cancellation clears phase progress after the real fetch stops', options, async () => {
  const instance = await browser(), page = await fixturePage(instance,await instance.context())
  try {
    const result = await page.evaluate(`
      ${prepare}
      const pine = (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      window.stopped = false;
      const NativeWorker=Worker;
      window.Worker=class extends NativeWorker { terminate(){stopped=true;super.terminate()} };
      window.fetch = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => { stopped = true; reject(new DOMException('Cancelled', 'AbortError')) }));
      const run = await pine.run(input), app = mount();
      await waitFor(() => document.querySelector('.run-status progress'));
      [...document.querySelectorAll('.tester-controls button')].find(node => node.innerText.trim() === 'Cancel').click();
      await waitFor(() => document.querySelector('.run-status')?.textContent.includes('Cancelled'));
      const result = { stopped, progress: !!document.querySelector('.run-status progress'), status: (await pine.getRun(run.id)).status };
      app.unmount(); return result;
    `, request)
    assert.deepEqual(result, { stopped: true, progress: false, status: 'cancelled' })
  } finally { await page.close() }
})

test('remote cancellation reaches a persisted Pine run before submission returns', options, async () => {
  const instance = await browser(), context = await instance.context(), page = await instance.page(context), other = await instance.page(context)
  try {
    const id = await page.evaluate(`
      const NativeChannel = BroadcastChannel;
      window.BroadcastChannel = class extends NativeChannel { constructor(name) { super(name); this.addEventListener('message', () => { window.signalSeen = true }) } };
      const { browserPineStore } = await import('/src/modules/personal/browserStore.ts');
      window.pine = (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      const update = browserPineStore.update; window.writes = [];
      browserPineStore.update = async (...args) => { writes.push('begin'); const value = await update(...args); writes.push(value.run.status); if (!window.pendingId) {
        window.pendingId = value.run.id; await new Promise(resolve => { window.releaseAdmission = resolve });
      } return value };
      window.admission = pine.run(input); admission.catch(() => {});
      const deadline = performance.now() + 5000;
      while (!window.pendingId) { if (performance.now() > deadline) throw new Error('Run was never persisted'); await new Promise(resolve => setTimeout(resolve, 0)) }
      return pendingId;
    `, request)
    await other.evaluate(`window.remote = (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns.cancel(input); remote.catch(() => {});`, id)
    const status = await page.evaluate(`
      const deadline = performance.now() + 5000;
      while (!window.signalSeen) { if (performance.now() > deadline) throw new Error('Early cancellation never reached the owner'); await new Promise(resolve => setTimeout(resolve, 0)) }
      releaseAdmission();
      return await Promise.race([admission.then(run => run.status), new Promise(resolve => setTimeout(async () => resolve({ writes, locks: await navigator.locks.query() }), 5000))]);
    `)
    assert.equal(status, 'cancelled')
    assert.equal(await other.evaluate(`return (await remote).status;`), 'cancelled')
  } finally {
    await page.evaluate(`window.releaseAdmission?.(); await Promise.race([window.admission?.catch(() => {}), new Promise(resolve => setTimeout(resolve, 1000))]);`)
    await page.close(); await other.close()
  }
})

test('actual browser Pine progress reaches the tester as phase work and ends with a usable report', options, async () => {
  const instance = await browser(), page = await fixturePage(instance,await instance.context())
  try {
    const values = await page.evaluate(`
      ${prepare}
      const pine = (await import('/src/modules/chartWorkspace/browserPineRuns.ts')).browserPineRuns;
      const bars = Array.from({ length: 4001 }, (_, i) => ({ time: input.start + i * 60000, closeTime: input.start + (i + 1) * 60000, open: 100, high: 101, low: 99, close: 100, volume: 1, closed: true }));
      const symbol = { id: input.symbol, symbol: 'BTCUSDT', name: 'BTC/USDT', exchange: 'binance', market: 'spot', currency: 'USDT', timezone: 'Etc/UTC', session: '24x7', close_only: false, metadata: {}, timeframes: ['1m'] };
      let allowMarket; const marketGate = new Promise(resolve => { allowMarket = resolve });
      const originalFetch = fetch;
      window.fetch = async (url, init) => {
        if (!String(url).includes('/chart-workspace/bars?')) return originalFetch(url, init);
        await marketGate;
        if (init.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        const start = Number(new URL(url, location.origin).searchParams.get('start'));
        return new Response(JSON.stringify({ symbol, bars: bars.filter(bar => bar.time >= start).slice(0, 1000), timeframe: '1m', source: 'controlled-exchange' }));
      };
      // Hold transport after a real counted producer update. The worker still
      // computes normally; queued messages retain their original order/payloads.
      let release; window.producerGate = new Promise(resolve => { release = resolve });
      const NativeWorker = Worker;
      window.Worker = class extends NativeWorker {
        set onmessage(consumer) { let chain = Promise.resolve(); super.onmessage = event => {
          chain = chain.then(async () => { await consumer.call(this, event);
            if (event.data.type === 'progress' && event.data.value.progress.mode === 'measured' && !window.firstFrame) {
              window.firstFrame = event.data.value; await producerGate;
            }
          });
        } }
      };
      const run = await pine.run(input), app = mount();
      await waitFor(() => document.querySelector('.run-status progress'));
      const loading = { status: (await pine.getRun(run.id)).status, measured: document.querySelector('progress').hasAttribute('value'), percent: document.querySelector('.run-status').textContent.includes('%') };
      allowMarket();
      await waitFor(() => document.querySelector('.run-status progress')?.hasAttribute('value'));
      const measured = { frame: firstFrame, value: Number(document.querySelector('progress').getAttribute('value')), text: document.querySelector('.run-status').textContent };
      release();
      await waitFor(() => document.querySelector('.tester-result'));
      const completed = { status: (await pine.getRun(run.id)).status, progress: !!document.querySelector('.run-status progress'), total: (await pine.records(run.id, 'equity', 3999, 2)).total };
      app.unmount(); return { loading, measured, completed };
    `, request)
    assert.deepEqual(values.loading, { status: 'loading', measured: false, percent: false })
    assert.equal(values.measured.frame.progress.total, 4001)
    assert.equal(values.measured.frame.progress.unit, 'candles')
    assert.equal(values.measured.value, values.measured.frame.progress.completed / 4001 * 100)
    assert.match(values.measured.text, /Computing strategy/)
    assert.deepEqual(values.completed, { status: 'completed', progress: false, total: 4001 })
  } finally { await page.close() }
})

test('server Pine HTTP outputs use the same tester stages, cancellation and terminal presentation', {
  ...options, skip: options.skip || !process.env.OPENTRADING_CONTRACT_FIXTURES,
}, async () => {
  await session?.close(); session = await browserSession({ publicSite: false })
  const fixture = name => JSON.parse(readFileSync(path.join(process.env.OPENTRADING_CONTRACT_FIXTURES, name), 'utf8'))
  let current = fixture('pine-loading.json')
  session.respond('/api/v1/chart-workspace/pine-runs', () => [current])
  session.respond('/api/v1/chart-workspace/pine-runs/page', () => ({items:[current],total:1,offset:0,limit:20}))
  session.respond('/api/v1/chart-workspace/pine-runs/' + current.id, () => current)
  session.respond('/api/v1/chart-workspace/pine-runs/' + current.id + '/cancel', () => current = fixture('pine-cancelled.json'))
  let page = await session.page(await session.context())
  try {
    const cancelled = await page.evaluate(`
      ${prepare}
      const app = mount(); await waitFor(() => document.querySelector('.run-status progress'));
      const measured = document.querySelector('progress').hasAttribute('value');
      [...document.querySelectorAll('.tester-controls button')].find(node => node.innerText.trim() === 'Cancel').click();
      await waitFor(() => document.querySelector('.run-status')?.textContent.includes('Cancelled'));
      const result = { measured, progress: !!document.querySelector('.run-status progress') }; app.unmount(); return result;
    `)
    assert.deepEqual(cancelled, { measured: false, progress: false })
    await page.close()
    current = fixture('pine-saving.json')
    session.respond('/api/v1/chart-workspace/pine-runs/' + current.id, () => current)
    session.respond('/api/v1/chart-workspace/pine-runs/' + current.id + '/records', fixture('pine-equity.json'))
    page = await session.page(await session.context())
    const saving = await page.evaluate(`
      ${prepare}
      window.app = mount(); await waitFor(() => document.querySelector('.run-status')?.textContent.includes('Saving report'));
      return { measured: document.querySelector('progress').hasAttribute('value'), percent: document.querySelector('.run-status').textContent.includes('%') };
    `)
    assert.deepEqual(saving, { measured: false, percent: false })
    current = fixture('pine-completed.json')
    const completed = await page.evaluate(`await waitFor(() => document.querySelector('.tester-result')); const result = !document.querySelector('.run-status progress'); app.unmount(); return result;`)
    assert.equal(completed, true)
  } finally { await page.close() }
})
