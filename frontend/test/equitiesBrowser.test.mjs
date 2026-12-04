import test from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'

test('Chinese stock search, ETF selection and daily replay use the same verified market identity',{
  timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER,
},async()=>{
  const session=await browserSession({publicSite:false}),page=await session.page(await session.context())
  try{
    await page.viewport(1440,900);assert.deepEqual(await mountWorkspace(page),[])
    const selected=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const stock={id:'yahoo:stock:AAPL',symbol:'AAPL',name:'Apple Inc.',exchange:'NASDAQ',market:'stock',currency:'USD',timezone:'America/New_York',
        session:'0930-1600:23456',timeframes:['1m','1h','1d'],aliases:['AAPL.US','NASDAQ:AAPL'],metadata:{mintick:.01,mincontract:1,pointvalue:1,symbol_verified:false,data_status:'delayed',data_delay_ms:900000,history_start:Date.UTC(2025,10,20)}};
      const fund={...stock,id:'yahoo:etf:SPY',symbol:'SPY',name:'SPDR S&P 500 ETF Trust',market:'etf',exchange:'NYSEARCA',aliases:['SPY.US','NYSEARCA:SPY']};
      window.equitySearches=[];window.equityResolves=[];
      chartApi.searchSymbols=async text=>{equitySearches.push(text);const item=text.includes('基金')?fund:stock;if(!catalog.some(symbol=>symbol.id===item.id))catalog.push(item);return [item]};
      chartApi.symbols=async key=>{if(key){equityResolves.push(key);const item=catalog.find(item=>item.id===key);if(item)item.metadata={...item.metadata,symbol_verified:true}}return catalog};
      const originalBars=chartApi.bars;
      window.stockSessions=[20,21,24,25,26,28].map(day=>({day:Date.UTC(2025,10,day),start:Date.UTC(2025,10,day,14,30),end:Date.UTC(2025,10,day,day===28?18:21)}));
      const equityBars=async query=>{
        const info=catalog.find(info=>info.id===query.symbol);if(!['stock','etf'].includes(info?.market))return originalBars(query);
        queries.push({...query});const rows=[];
        for(const session of stockSessions){
          const step=query.timeframe==='1d'?86400000:query.timeframe==='1h'?3600000:60000;
          for(let at=query.timeframe==='1d'?session.day:session.start;at<session.end;at+=step){
            rows.push({time:at,closeTime:query.timeframe==='1d'?session.end:Math.min(at+step,session.end),open:100,high:103,low:99,close:102,volume:20,closed:true,sessionStart:session.start,sessionEnd:session.end});
            if(query.timeframe==='1d')break;
          }
        }
        let bars=rows.filter(bar=>bar.time<=(query.end??Date.now())&&(query.start==null||bar.time>=query.start));
        bars=query.start==null?bars.slice(-(query.limit??1000)):bars.slice(0,query.limit??1000);
        return {symbol:info,timeframe:query.timeframe,bars,source:'stock-fixture',observed_at:Date.now()};
      };
      chartApi.bars=equityBars;
      chartApi.replayBars=async query=>{
        const data=await equityBars(query);data.bars=data.bars.filter(bar=>bar.closeTime<=query.end);
        if(query.start!=null&&['stock','etf'].includes(data.symbol.market)){
          const upper=data.bars.length>=(query.limit??1000)?data.bars.at(-1).closeTime:query.end;
          const spans=query.timeframe==='1d'?stockSessions.map(session=>[session.day,session.end]):stockSessions.map(session=>[session.start,session.end]);
          const ranges=[];let cursor=query.start;
          for(const [left,right] of spans){if(right<=cursor||left>=upper)continue;if(left>cursor)ranges.push({start:cursor,end:Math.min(left,upper)});cursor=Math.max(cursor,right)}
          if(cursor<upper)ranges.push({start:cursor,end:upper});
          data.replay_coverage={complete:true,non_trading_ranges:ranges,missing_ranges:[],next_start:stockSessions.find(session=>session.start>upper)?.start};
        }
        return data;
      };
      chartApi.intervalWindow=async(id,tf,at)=>{
        const session=stockSessions.find(session=>session.end>at);if(!session)throw Error('Fixture calendar exhausted');
        if(tf==='1d')return {time:session.day,closeTime:session.end};
        const size=tf==='1h'?3600000:60000,time=session.start+Math.floor(Math.max(0,at-session.start)/size)*size;
        return {time,closeTime:Math.min(time+size,session.end)};
      };
      document.querySelector('.cw-symbol').click();await settle();
      const field=document.querySelector('.symbol-picker input');field.value='苹果';field.dispatchEvent(new Event('input',{bubbles:true}));
      await waitFor(()=>document.querySelector('.symbol-results button strong')?.textContent==='Apple Inc.');
      const label=document.querySelector('.symbol-results button small').textContent;
      const stockFilter=[...document.querySelectorAll('.symbol-filters button')].find(button=>button.textContent==='股票');stockFilter.click();
      await settle();
      await waitFor(()=>document.querySelector('.symbol-results button strong')?.textContent==='Apple Inc.');
      document.querySelector('.symbol-results button').click();await waitFor(()=>workspace.active.symbol.includes('yahoo:stock:AAPL'));
      await workspace.active.chart.historyComplete();await settle();
      window.stockId=stock.id;
      return {id:workspace.active.symbol,label,queries:equitySearches,resolves:equityResolves,type:(await setup.chart.provider?.getSymbolInfo?.(stock.id))?.type,
        stockRegistered:setup.symbols.some(info=>info.id===stock.id),errors};
    `)
    assert.ok(selected.id.includes('yahoo:stock:AAPL'));assert.ok(selected.label.includes('股票'))
    assert.ok(selected.queries.includes('苹果'));assert.ok(selected.resolves.includes('yahoo:stock:AAPL'));assert.equal(selected.stockRegistered,true)
    assert.deepEqual(selected.errors,[])

    const replay=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {OpenTradingProvider}=await import('/src/modules/chartWorkspace/provider.ts');
      const provider=new OpenTradingProvider(()=>{});provider.catalog=catalog;
      const info=await provider.getSymbolInfo('NASDAQ:AAPL');provider.destroy();
      await setup.setPeriod('1d');await workspace.active.chart.historyComplete();
      const replay=setup.chart.replay;await replay.start(Date.UTC(2025,10,28,17,59),false,{exact:true});
      if(replay.error.value)throw Error(replay.error.value);
      const before={time:replay.now.value,bar:{...replay.visibleBars.at(-1)}};
      await replay.step();const after={time:replay.now.value,bar:{...replay.visibleBars.at(-1)}};
      await replay.exit();
      document.querySelector('.cw-symbol').click();await settle();
      [...document.querySelectorAll('.symbol-filters button')].find(button=>button.textContent==='ETF').click();
      const field=document.querySelector('.symbol-picker input');field.value='指数基金';field.dispatchEvent(new Event('input',{bubbles:true}));
      await waitFor(()=>document.querySelector('.symbol-results button strong')?.textContent==='SPDR S&P 500 ETF Trust');
      document.querySelector('.symbol-results button').click();await waitFor(()=>workspace.active.symbol.includes('yahoo:etf:SPY'));
      await workspace.active.chart.historyComplete();await settle();
      return {before,after,type:info.type,final:workspace.active.symbol,header:document.querySelector('.cw-symbol').textContent,errors};
    `)
    assert.equal(replay.type,'stock')
    assert.equal(replay.before.time,Date.UTC(2025,10,28,17,59));assert.equal(replay.before.bar.closed,false)
    assert.equal(replay.after.time,Date.UTC(2025,10,28,18));assert.equal(replay.after.bar.closed,true)
    assert.equal(replay.after.bar.closeTime,Date.UTC(2025,10,28,18))
    assert.ok(replay.final.includes('yahoo:etf:SPY'));assert.ok(replay.header.includes('ETF'));assert.deepEqual(replay.errors,[])
  }finally{await page.close();await session.close()}
})
