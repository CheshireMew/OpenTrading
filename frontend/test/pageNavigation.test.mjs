import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'
import { installVisibilityProbe } from './helpers/visibility.mjs'
import { auditControlAlignment } from './helpers/controlAlignment.mjs'
import { auditTableAlignment } from './helpers/tableAlignment.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout:90_000, skip:!process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }
const liquidity = {
  schema_version:'signal-lab.liquidity.v1',score:42,raw_score:.2,state:'正常',tone:'normal',coverage:100,updated_at:'2026-11-30',
  thresholds:{p20:20,p50:50,p80:80,sample_size:100},alerts:[],components:[],
  history:[{date:'2026-11-28',score:40},{date:'2026-11-29',score:42}],
  indicators:[{indicator_id:'TGA',name:'财政部账户',unit:'M USD',current_value:100,last_updated:'2026-11-30',
    group_label:'政策与准备金池',group_description:'',description:'',is_scored:false,data_lag_days:0,is_stale:false,
    history:[{date:'2026-11-28',value:90},{date:'2026-11-29',value:100}]}],
}
function installResponses() {
  session.respond('/api/v1/signal-lab/liquidity',liquidity)
  const end=Math.floor(Date.now()/86400000)*86400000
  const items=Array.from({length:60},(_,i)=>({timestamp:end-(60-i)*86400000,open:100+i,high:103+i,low:98+i,close:101+i,volume:10}))
  const history={symbol:'BTC/USDT',timeframe:'1d',source:'binance',items,coverage:{complete:true,missing_ranges:[]}}
  session.respond('/api/v1/full_history',history)
  session.respond('/api/v1/binance/market/klines',history)
}
const prepare = `
  const {createApp,createPinia,nextTick,createRouter,createMemoryHistory}=await import('/test/helpers/vuePage.ts');
  const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
  (await import('/src/composables/useTheme.ts')).useTheme().theme.value='dark';
  window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(e.reason?.stack||String(e.reason)));
  window.calls={};window.held={};window.pending={};window.requests={};
  window.stub=(owner,name,value,key=name)=>{owner[name]=(...args)=>{
    calls[key]=(calls[key]||0)+1;
    (requests[key]??=[]).push(args);
    const response=()=>structuredClone(typeof value==='function'?value(...args):value);
    return held[key]||window.holdAll?new Promise(resolve=>(pending[key]??=[]).push(()=>resolve(response()))):Promise.resolve(response());
  }};
  window.release=key=>{held[key]=false;(pending[key]||[]).splice(0).forEach(resolve=>resolve())};
  const {Chart}=await import('/src/utils/chartJsRuntime.ts');Chart.defaults.animation=false;
  window.sockets=[];
  class Socket {
    static OPEN=1;static CONNECTING=0;static CLOSED=3;
    readyState=1;subscriptions=new Map();
    constructor(){sockets.push(this);queueMicrotask(()=>this.onopen?.())}
    send(raw){const m=JSON.parse(raw);if(m.type==='subscribe')this.subscriptions.set(m.symbol+':'+m.timeframe,m);if(m.type==='unsubscribe')this.subscriptions.delete(m.symbol+':'+m.timeframe)}
    close(){this.readyState=3;this.subscriptions.clear();this.onclose?.()}
  }
  window.WebSocket=Socket;
  const {chartApi}=await import('/test/helpers/chartApi.ts');
  const infos=['BTC','ETH'].map(base=>({id:'binance:spot:'+base+'USDT',symbol:base+'USDT',name:base+'/USDT',exchange:'binance',market:'spot',currency:'USDT',
    timezone:'Etc/UTC',session:'24x7',timeframes:['15m','1h','1d'],metadata:{mintick:.01,pricescale:100,minmove:1,pointvalue:1,mincontract:.001}}));
  const end=Math.floor(Date.now()/86400000)*86400000;
  const bars=Array.from({length:48},(_,i)=>({time:end-(48-i)*86400000,closeTime:end-(47-i)*86400000,open:100+i,high:103+i,low:98+i,close:101+i,volume:10,closed:true}));
  window.infos=infos;
  stub(chartApi,'symbols',infos);stub(chartApi,'searchSymbols',infos);stub(chartApi,'quotes',[]);stub(chartApi,'documents',[]);
  stub(chartApi,'save',(kind,id,body)=>({id,name:body.name,version:1,data:body.data,updated_at:Date.now()}));
  stub(chartApi,'bars',q=>({symbol:infos.find(item=>item.id===q.symbol)||infos[0],timeframe:q.timeframe,source:'test',bars:bars.filter(row=>q.end===undefined||row.time<=q.end)}));
  stub(chartApi,'runs',[]);stub(chartApi,'runPage',{offset:0,total:0,items:[],limit:20});
  stub(chartApi,'run',{});stub(chartApi,'capabilities',{supported:[],limited:[],unsupported:[]});
  const market=await import('/src/modules/market/api.ts');
  stub(market.marketCatalogApi,'getSymbols',infos.map(item=>({symbol:item.name,name:item.name,asset_class:'crypto',market:'CRYPTO',currency:'USDT',exchange:'binance'})));
  stub(market.marketLiveApi,'getRealtime',{current_price:123,status:'fresh',indicators:{rsi:42}});
  const indicator={indicator_id:'FEAR_GREED',name:'恐惧贪婪',category:'Sentiment',current_value:40,last_updated:'2026-11-30',
    history:[{timestamp:'2026-11-28',value:39},{timestamp:'2026-11-29',value:40}],unit:'',description:''};
  stub(market.marketInsightApi,'getIndicators',[indicator]);
  const history={symbol:'BTC/USDT',timeframe:'1d',items:bars.map(row=>({timestamp:row.time,open:row.open,high:row.high,low:row.low,close:row.close,volume:row.volume}))};
  stub(market.marketHistoryApi,'getPriceHistory',history);stub(market.marketHistoryApi,'getCurrentPrice',{symbol:'BTC/USDT',timeframe:'1d',current_price:123,status:'fresh',timestamp:new Date().toISOString()});
  stub(market.marketHistoryApi,'getBitcoinHalving',{block_height:970000,block_timestamp:Date.now(),next_halving_height:1050000,estimated_at:Date.now(),confirmed_halvings_after_2024:[]});
  stub(market.marketHistoryApi,'getCurrentPriceBatch',{timeframe:'1d',items:[]});
  stub(market.binanceMarketApi,'getBinanceMarketPairs',{items:[],updated_at:Date.now(),load_errors:[]});
  stub(market.binanceMarketApi,'getBinanceMarketScores',{items:[],unavailable:[],revision:1,pending:0,reset:true});
  stub(market.binanceMarketApi,'getBinanceMarketLinkage',{items:[],revision:1,pending:0,failed:[],insufficient:[],as_of:Date.now()});
  stub(market.binanceMarketApi,'getBinanceMarketPage',{monitor:{items:[],updated_at:Date.now(),summary:{monitored_count:0,natural_count:0,momentum_count:0,focus_count:0}},
    spot_boards:{quote_volume_desc:{items:[]}},contract_boards:{quote_volume_desc:{items:[]}},load_errors:[],refresh_status:{monitor_ready:true,boards_ready:true,snapshot_ready:true}});
  stub(market.binanceWeb3Api,'getBinanceWeb3HeatRankBoards',{boards:{heat_score_desc:{items:[]}}});stub(market.binanceWeb3Api,'getBinanceWeb3AddressPnlRank',{items:[]});
  const {equityCatalogApi}=await import('/src/modules/market/equityCatalog.ts');
  stub(equityCatalogApi,'getCatalog',{updated_at:new Date().toISOString(),complete:true,sources:[],items:[{ticker:'AAPL',name:'Apple',name_zh:'苹果',asset_type:'stock',platforms:['binance'],trading_types:['perpetual'],offerings:[{platform:'binance',trading_type:'perpetual',symbol:'AAPLUSDT',product:'Futures',source:'binance',url:'https://example.com'}]}]});
  const {toolsApi}=await import('/src/modules/tools/api.ts');
  stub(toolsApi,'getContract',{compare_defaults:{symbol_a:'BTC',symbol_b:'ETH',days:1,timeframe:'1h'},dca_defaults:{symbol:'BTC/USDT',amount:100,start_date:'',investment_time:'00:00',timezone:'Asia/Shanghai',strategy:'standard'},dca_strategies:['standard','ema_deviation'],dca_multiplier_default:2,dca_max_days:3650});
  stub(toolsApi,'comparePairs',{});stub(toolsApi,'runSimulation',{});
  const {systemApi}=await import('/src/modules/system/api.ts');
  stub(systemApi,'getCurrencyRates',{base:'USD',rates:{USD:1,USDT:1},aliases:{USDT:'USD'},supported:[{code:'USD',name:'USD',symbol:'$',locale:'en-US',fraction_digits:2}],updated_at:new Date().toISOString(),source:'test',is_fallback:false});
  const {strategyComparisonApi}=await import('/src/modules/tools/strategyComparisonApi.ts');
  stub(strategyComparisonApi,'status',{status:'not_started',symbol:'binance:spot:BTCUSDT',timeframe:'4h',accounts:[],can_start:true,can_stop:false});
  stub(systemApi,'getBinanceAccount',{configured:false,markets:['spot','usdm'],historyDays:30});
  stub(systemApi,'getFredConfig',{configured:false,managedByEnvironment:false});
  stub(systemApi,'getConfig',{version:'test',exchange:'binance',symbols:['BTC/USDT'],timeframe:'1h',indicators:{},runtime:{database_engine:'sqlite',cache_backend:'memory'}});
  stub(systemApi,'getLlmConfig',{provider:'deepseek',apiKeySet:false,baseUrl:'https://api.deepseek.com',modelId:'deepseek-chat',presets:[{id:'deepseek',label:'DeepSeek',baseUrl:'https://api.deepseek.com',defaultModel:'deepseek-chat'}]});
  stub(systemApi,'getDataHealth',{status:'healthy',checkedAt:new Date().toISOString(),sources:[],summary:{}});stub(systemApi,'repairData',{});
  const {researchApi}=await import('/src/modules/research/api.ts');
  stub(researchApi,'listEvents',{items:[],nextCursor:null});
  const watchlist={id:'w1',name:'测试列表',version:1,archivedAt:null};
  const item={id:'i1',watchlistId:'w1',symbol:'BTC/USDT',assetClass:'crypto',displayName:'BTC',thesis:'已保存的观点',tags:[],version:1,archivedAt:null};
  stub(researchApi,'getWorkbench',{watchlists:[watchlist],items:[item],notes:[],alerts:[],events:[],unacknowledgedEventCount:0});
  stub(researchApi,'listNotes',{items:[],total:0,offset:0,limit:200});stub(researchApi,'listScreeners',{items:[]});stub(researchApi,'runScreener',{});stub(researchApi,'evaluateSignals',{});
  stub(researchApi,'listSignals',{items:[],total:0});stub(researchApi,'getSignalStats',{overall:{total:0,resolved:0},confidenceCalibration:[],bySource:[],byStrategy:[]});
  stub(researchApi,'getAsset',symbol=>({symbol,assetClass:'crypto',currentPrice:123,indicators:{rsi:42},history:[],watchItems:[],notes:[],signals:[],alerts:[],events:[],marketContext:{}}));
  await import('/src/style.css');
  await import('/src/styles/workspace-layouts.css');
  const {APP_ROUTE_DEFINITIONS}=await import('/src/app/navigation.ts');
  const routes=APP_ROUTE_DEFINITIONS.map(({nav,...record})=>({...record}));
  window.router=createRouter({history:createMemoryHistory(),routes});await router.push('/referrals');await router.isReady();
  window.app=createApp((await import('/src/App.vue')).default).use(i18n).use(createPinia()).use(router);
  app.config.errorHandler=error=>errors.push(String(error));app.mount('#app');
  window.settle=async()=>{await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
  window.wait=async check=>{const deadline=performance.now()+7000;while(!check()){if(performance.now()>deadline)throw Error('Navigation did not settle: '+check+' '+errors.join(';'));await new Promise(r=>setTimeout(r,20))}};
  window.visit=async path=>{await router.push(path);await settle()};
  window.pages=APP_ROUTE_DEFINITIONS.filter(record=>'component' in record).flatMap(record=>record.children?
    record.children.filter(child=>'component' in child).map(child=>({name:child.name,path:record.path+'/'+child.path})):
    [{name:record.name,path:record.name==='AssetResearch'?'/research/assets/BTC~USDT':record.name==='NotFound'?'/not-a-page':record.path}]);
  await settle();
`

test('failed tool setup retries on return and valid quotes expire without another response',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {toolsApi}=await import('/src/modules/tools/api.ts');
      const {marketLiveApi,marketHistoryApi,marketCatalogApi,marketIndexApi}=await import('/src/modules/market/api.ts');
      const {ensureSymbolCatalogLoaded}=await import('/src/modules/market/symbolCatalog.ts');
      const get=selector=>document.querySelector(selector);
      const original=toolsApi.getContract;
      const quote=()=>({symbol:'BTC/USDT',current_price:123,status:'fresh',indicators:{},timestamp:new Date().toISOString(),
        valid_until:new Date(Date.now()+800).toISOString()});
      stub(marketLiveApi,'getRealtime',quote);stub(marketHistoryApi,'getCurrentPrice',quote);
      for(const tool of ['compare','dca']){
        toolsApi.getContract=async()=>{throw Error('Tool defaults failed')};
        await visit('/tools/'+tool);
        await wait(()=>get('.'+tool+'-page .app-request-error button'));
        if(!get('.'+tool+'-submit').disabled)throw Error('Enabled before defaults: '+tool);
        toolsApi.getContract=original;
        await visit('/referrals');await visit('/tools/'+tool);
        await wait(()=>!get('.'+tool+'-submit').disabled&&!get('.'+tool+'-page .app-request-error'));
      }
      const label=()=>get('.dca-context-values dt').textContent;
      await wait(()=>get('.dca-context-values dd').textContent.includes('123'));
      const fresh=label();await wait(()=>label().includes('已过期'));
      const symbols=await marketCatalogApi.getSymbols();
      stub(marketCatalogApi,'getSymbols',[...symbols,{symbol:'SPX',asset_class:'index',currency:'USD',name:'S&P'}]);
      await ensureSymbolCatalogLoaded(true);
      stub(marketIndexApi,'getIndexPricingHistory',{data:[{timestamp:Date.UTC(2026,0,1),close:345}],symbol:'SPX',currency:'USD'});
      get('.dca-page').__vueParentComponent.setupState.config.symbol='SPX';
      await wait(()=>get('.dca-context-values dd').textContent.includes('345'));
      if(get('.dca-page .app-request-error')||!get('.dca-market-actions time'))throw Error('Index quote missing context');
      const index=label();
      await visit('/tools/halving');await wait(()=>get('.halving-current-price')?.textContent.includes('123'));
      const halving=get('.halving-price-label h3').textContent;
      await wait(()=>get('.halving-price-label h3').textContent.includes('已过期'));
      await visit('/referrals');await visit('/tools/halving');
      await wait(()=>get('.halving-price-label h3').textContent===halving);
      return {fresh,index,halving,reloads:calls.getCurrentPrice,contracts:calls.getContract,
        simulations:calls.runSimulation||0,comparisons:calls.comparePairs||0,errors};
    `)
    assert.deepEqual(result,{fresh:'当前币价',index:'最近收盘价',halving:'当前价格',reloads:2,contracts:2,simulations:0,comparisons:0,errors:[]})
  }finally{await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('each failed settings read keeps its own retry and locks writes until recovery',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {systemApi}=await import('/src/modules/system/api.ts');
      const keys=['getBinanceAccount','getLlmConfig','getConfig','getFredConfig'];
      const originals=keys.map(key=>systemApi[key]);
      for(const key of keys)systemApi[key]=async()=>{throw Error('Service unavailable')};
      await visit('/settings');
      const buttons=()=>[...document.querySelectorAll('.app-settings-section .app-request-error button')];
      await wait(()=>buttons().length===keys.length);
      await new Promise(resolve=>setTimeout(resolve,6200));
      const locked=()=>[document.querySelector('#settings-binance form').inert,
        document.querySelector('#settings-model [aria-busy]').inert,
        !document.querySelector('#settings-fred form')];
      const before=locked(),missing=document.body.innerText.includes('API Key 未设置');
      const retries=buttons().length;
      keys.forEach((key,i)=>systemApi[key]=originals[i]);
      for(const button of buttons())button.click();
      await wait(()=>!buttons().length&&!locked().some(Boolean));
      return {before,missing,retries,reads:keys.map(key=>calls[key]),errors};
    `)
    assert.deepEqual(result,{before:[true,true,true],missing:false,retries:4,reads:[1,1,1,1],errors:[]})
  }finally{await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('a slow layout keeps early edits and permits chart reads while writes wait',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {createChartCommands}=await import('/src/modules/chartWorkspace/cli/chart.ts');
      const documents=chartApi.documents;
      let finish,finishLists;
      chartApi.documents=kind=>kind==='layouts'?new Promise(resolve=>finish=resolve):
        kind==='watchlists'?new Promise(resolve=>finishLists=resolve):documents(kind);
      await visit('/');
      const state=()=>document.querySelector('.chart-workspace')?.__vueParentComponent.setupState;
      await wait(()=>state()?.workspace&&finish&&finishLists&&state().ready.scripts);
      const {chart,layoutsController:layouts,ready}=state(),ctx={chart,layouts,ready,active:()=>true};
      const execute=createChartCommands(ctx),read=await execute(ctx,'chart.read',{});
      let blocked;
      try{await execute(ctx,'chart.draw',{})}catch(error){blocked=error.code}
      finishLists(['one','two'].map(id=>({id,name:id,version:1,data:{symbols:[]}})));
      await wait(()=>ready.watchlists);
      const data={state:JSON.parse(JSON.stringify(chart.snapshot())),bottomTab:'',rightWidth:405,watchlistId:'two'};
      document.querySelector('.cw-bottom-tabs button').click();await settle();
      finish([{id:'default',name:'Saved',version:1,data}]);
      await wait(()=>ready.layouts);await settle();
      const saved=requests.save?.find(([kind])=>kind==='layouts')?.[2].data;
      return {loaded:read.ready.layouts,chart:read.cells.length,blocked,tab:state().bottomTab,width:state().rightWidth,
        list:state().watchlistId,savedList:saved?.watchlistId,savedTab:saved?.bottomTab,savedWidth:saved?.rightWidth,errors};
    `)
    assert.deepEqual(result,{loaded:false,chart:1,blocked:'not_ready',tab:'editor',width:405,list:'two',savedList:'two',savedTab:'editor',savedWidth:405,errors:[]})
  }finally{await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('late watchlists do not silently change an untouched layout and Pine has one retry',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {documentCommand}=await import('/src/modules/chartWorkspace/cli/documents.ts');
      let finish,finishLists,scriptFailed=true;
      chartApi.documents=async kind=>{
        if(kind==='layouts')return new Promise(resolve=>finish=resolve);
        if(kind==='watchlists')return new Promise(resolve=>finishLists=resolve);
        if(scriptFailed)throw Error('Script catalog offline');
        return [];
      };
      chartApi.runPage=async()=>{throw Error('Runs offline')};
      await visit('/');
      const state=()=>document.querySelector('.chart-workspace')?.__vueParentComponent.setupState;
      await wait(()=>state()?.workspace&&finish&&finishLists);
      const {chart,ready}=state();
      let unavailable;
      try{await documentCommand({ready},'pine.list',{})}catch(error){unavailable=error.code}
      const data={state:JSON.parse(JSON.stringify(chart.snapshot())),watchlistId:'two',rightWidth:415};
      finishLists(['one','two'].map(id=>({id,name:id,version:1,data:{symbols:[]}})));
      await wait(()=>ready.watchlists);await settle();
      finish([{id:'default',name:'Saved',version:1,data}]);
      await wait(()=>ready.layouts);await settle();
      const writes=requests.save?.filter(([kind])=>kind==='layouts').length||0;
      scriptFailed=false;
      document.querySelector('.chart-workspace .app-request-error button').click();
      await wait(()=>ready.scripts);
      state().bottomTab='tester';
      await wait(()=>document.querySelector('.pine-history .app-request-error button'));
      document.querySelector('.pine-history-bar button').click();await settle();
      const retries=document.querySelectorAll('.chart-workspace .app-request-error').length;
      const empty=document.body.innerText.includes('没有匹配的回测');
      stub(chartApi,'runPage',{offset:0,total:0,items:[],limit:20});
      document.querySelector('.pine-history .app-request-error button').click();
      await wait(()=>document.body.innerText.includes('没有匹配的回测'));
      return {list:state().watchlistId,writes,unavailable,retries,empty,remaining:document.querySelectorAll('.chart-workspace .app-request-error').length,errors};
    `)
    assert.deepEqual(result,{list:'two',writes:0,unavailable:'not_ready',retries:1,empty:false,remaining:0,errors:[]})
  }finally{await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('asset observation and watchlist failures recover independently',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try {
    await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {symbols,documents}=chartApi;
      chartApi.symbols=chartApi.documents=async()=>{throw Error('Offline')};
      await visit('/indicators/asset-observation');
      const retries=()=>document.querySelectorAll('.observation-page .app-request-error button');
      await wait(()=>retries().length===2);
      chartApi.documents=documents;retries()[1].click();
      await wait(()=>retries().length===1);
      const before=calls.symbols||0;
      chartApi.symbols=symbols;retries()[0].click();
      await wait(()=>document.querySelector('.observation-price')&&!retries().length);
      return {before,lists:calls.documents,errors};
    `)
    assert.deepEqual(result,{before:0,lists:1,errors:[]})
  }finally{await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance monitor starts on all results despite a saved focus filter and keeps manual changes during refresh',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.viewport(1440,900)
    await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      localStorage.setItem('opentrading_page_snapshot:indicators:binance-market',JSON.stringify({version:2,savedAt:Date.now(),data:{mode:'focus',minRisePct:7,riseEnabled:true,marketFilter:'usdm'}}));
      localStorage.setItem('opentrading:preferences:binance-market-view',JSON.stringify({query:'BTC'}));
      localStorage.setItem('opentrading:preferences:binance-market-chart',JSON.stringify({chartTimeframe:'4h'}));
      const items=[{symbol:'BTCUSDT',market:'spot',price_change_pct:8,verdict:'优先关注'},{symbol:'ETHUSDT',market:'usdm',price_change_pct:11,verdict:'继续跟踪'}];
      stub(binanceMarketApi,'getBinanceMarketPairs',{items:items.map(item=>({...item,quote_asset:'USDT'})),updated_at:Date.now()});
      stub(binanceMarketApi,'getBinanceMarketScores',{revision:1,reset:true,items,pending:0,unavailable:[]});
      stub(binanceMarketApi,'getBinanceMarketPage',{monitor:{items,updated_at:Date.now(),summary:{monitored_count:2,focus_count:1}},load_errors:[]});
      const rows=()=>[...document.querySelectorAll('#binance-panel-monitor .market-row-clickable')];
      const active=()=>document.querySelector('#binance-filters .market-filter-options button[aria-pressed=true]').textContent.trim();
      await visit('/indicators/binance-market');await wait(()=>rows().length>0);
      const threshold=()=>[document.querySelector('.binance-rise-filter input').checked,document.querySelector('.binance-rise-filter input[type=number]').value];
      const initial=[active(),rows().length,...threshold(),calls.bars||0];
      const metrics=()=>document.querySelector('.binance-metrics-toggle');
      metrics().click();await settle();
      document.querySelector('.binance-rise-filter input').click();await settle();
      document.querySelectorAll('#binance-filters .market-filter-options button')[1].click();await settle();
      document.querySelector('.binance-refresh').click();await settle();
      const filtered=[active(),rows().length,...threshold(),metrics().getAttribute('aria-expanded')];
      await visit('/referrals');await visit('/indicators/binance-market');
      const returned=[active(),rows().length,...threshold(),metrics().getAttribute('aria-expanded')];
      rows().find(row=>row.textContent.includes('BTCUSDT')).click();await wait(()=>calls.bars);
      return {initial,filtered,returned,query:requests.bars[0][0].timeframe,errors};
    `)
    assert.deepEqual(result,{initial:['全部',2,true,'5',0],filtered:['优先关注',1,false,'5','false'],returned:['全部',2,true,'5','true'],query:'5m',errors:[]})
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance market retains the last complete snapshot on a USDM outage and retries automatically',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      const pair={symbol:'BTCUSDT',market:'usdm',price_change_pct:9,quote_asset:'USDT'};
      let state=0;
      stub(binanceMarketApi,'getBinanceMarketPairs',()=>state===1
        ? {items:[{...pair,market:'spot'}],updated_at:2,load_errors:['usdmListings','contractTicker','contractFunding']}
        : {items:[{...pair,symbol:state===0?'BTCUSDT':'ETHUSDT'}],updated_at:state+1,load_errors:[]});
      await visit('/indicators/binance-market');await settle();
      const read=()=>[document.querySelector('.market-row-clickable')?.dataset.pair,
        document.body.textContent.includes('暂时显示上次行情')];
      const initial=read();
      let retry;
      const schedule=window.setTimeout.bind(window);
      window.setTimeout=(fn,ms,...args)=>{if(ms===10000)retry=fn;return schedule(fn,ms,...args)};
      state=1;document.querySelector('.binance-refresh').click();await settle();
      const retained=read();
      state=2;retry();await settle();
      return {initial,retained,recovered:read(),errors};
    `)
    assert.deepEqual(result,{initial:['usdm:BTCUSDT',false],retained:['usdm:BTCUSDT',true],recovered:['usdm:ETHUSDT',false],errors:[]})
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance market searches USDT listings only and filters both sides of a 5% move',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      localStorage.setItem('opentrading_page_snapshot:indicators:binance-market',JSON.stringify({version:2,savedAt:Date.now(),data:{sort:{field:'price_change_pct',direction:'desc'}}}));
      const items=Array.from({length:205},(_,i)=>({symbol:'S'+i+'USDT',market:'spot',quote_asset:'USDT',price_change_pct:1}));
      items.push(...[5,-5,5.01,-5.01,null].map((change,i)=>({symbol:'F'+i+'USDT',market:'usdm',quote_asset:'USDT',price_change_pct:change})));
      items.push({symbol:'HOMEUSDT',market:'spot',quote_asset:'USDT',price_change_pct:-9},
        {symbol:'HOMETRY',market:'spot',quote_asset:'TRY',price_change_pct:21},
        {symbol:'HOMEUSDC',market:'usdm',quote_asset:'USDC',price_change_pct:-10},
        {symbol:'ETHBTC',market:'spot',quote_asset:'BTC',price_change_pct:-9});
      stub(binanceMarketApi,'getBinanceMarketPairs',{items,updated_at:Date.now()});
      stub(binanceMarketApi,'getBinanceMarketPage',{monitor:{items:[{market:'spot',symbol:'DELISTEDUSDT',price_change_pct:10}],updated_at:Date.now()}});
      held.getBinanceMarketPage=true;
      await visit('/indicators/binance-market');
      const get=selector=>document.querySelector('.binance-market-page '+selector);
      const rows=()=>[...document.querySelectorAll('#binance-panel-monitor .market-row-clickable')];
      const names=()=>rows().map(row=>row.querySelector('button').textContent.trim());
      const count=()=>get('.app-panel-header p').textContent.trim();
      const initial=[count(),get('.binance-rise-filter label').textContent.trim(),get('input[type=checkbox]').checked];
      get('input[type=checkbox]').click();await settle();
      release('getBinanceMarketPage');await settle();
      const search=get('input[type=search]');
      const find=async value=>{search.value=value;search.dispatchEvent(new Event('input'));await settle()};
      await find('home');
      const found=names();
      await find('');
      for(let pass=0;pass<3 && rows().length<211;pass++){
        const n=rows().length;
        rows().at(-1).scrollIntoView({block:'center'});await wait(()=>rows().length>n);
      }
      const bottom=[count(),names().at(-1)];
      get('input[type=checkbox]').click();await settle();
      const both=names();
      get('[aria-label="全部市场"] button:nth-child(3)').click();await settle();
      get('th:nth-child(2) button').click();await settle();get('th:nth-child(2) button').click();await settle();
      const usdm=names();
      get('input[type=checkbox]').click();await settle();const unfiltered=names();
      get('.binance-clear-filters').click();await settle();
      return {initial,found,bottom,both,usdm,unfiltered,restored:count(),reads:calls.getBinanceMarketPairs,bars:calls.bars||0,errors};
    `)
    assert.deepEqual(result,{initial:['3 个结果','涨跌幅阈值',true],found:['HOMEUSDT'],
      bottom:['211 个结果','F4USDT'],both:['HOMEUSDT','F2USDT','F3USDT'],usdm:['F3USDT','F2USDT'],
      unfiltered:['F3USDT','F1USDT','F0USDT','F2USDT','F4USDT'],restored:'211 个结果',reads:1,bars:0,errors:[]})
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance market separates crypto from TradFi and scores only the selected asset class',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      const pair={symbol:'BTCUSDT',market:'usdm',price_change_pct:8,quote_asset:'USDT',asset_class:'crypto',last_price:105};
      const mu={...pair,symbol:'MUUSDT',asset_class:'tradfi',price_change_pct:9,last_price:84,mark_price:100};
      const items=[pair,{...pair,market:'spot',last_price:100},mu,{...mu,symbol:'MUBUSDT',market:'spot',last_price:100,price_change_pct:1},
        {...pair,symbol:'RIVNUSDT',asset_class:'tradfi',price_change_pct:10},
        {...pair,symbol:'XAUUSDT',asset_class:'tradfi',price_change_pct:-7}];
      stub(binanceMarketApi,'getBinanceMarketPairs',{items,contract_by_spot:{BTCUSDT:'BTCUSDT',MUBUSDT:'MUUSDT'},updated_at:Date.now()});
      stub(binanceMarketApi,'getBinanceMarketScores',({asset_class})=>({revision:5,reset:true,pending:0,
        items:[],unavailable:[],illiquid:asset_class==='crypto'?[]:['usdm:RIVNUSDT']}));
      await visit('/indicators/binance-market');await settle();
      const read=()=>[...document.querySelectorAll('.market-row-clickable')].map(r=>r.dataset.pair);
      const assets=document.querySelector('.binance-asset-filter');
      const marked=()=>[...document.querySelectorAll('.binance-pair-name .binance-tradfi[aria-label="传统金融"]')]
        .filter(icon=>icon.querySelector('svg')?.getBoundingClientRect().width===16)
        .map(icon=>icon.closest('.market-row-clickable').dataset.pair);
      const change=async value=>{assets.value=value;assets.dispatchEvent(new Event('change'));await settle()};
      const initial=[assets.value,read()];
      document.querySelector('[aria-label="全部市场"] button:nth-child(2)').click();await settle();
      await change('tradfi');
      const tradfi=read();
      const markets=document.querySelectorAll('[aria-label="全部市场"] button');
      markets[1].click();await settle();
      const spot=[read(),marked()];
      markets[0].click();await settle();
      const search=document.querySelector('.binance-market-page input[type=search]');
      search.value='mubusdt';search.dispatchEvent(new Event('input'));await settle();
      const found=[read(),[...document.querySelectorAll('.market-row-clickable .binance-venue')].map(b=>b.dataset.market)];
      search.value='';search.dispatchEvent(new Event('input'));await settle();
      document.querySelector('label.binance-rise-filter input').click();await settle();
      const unfiltered=read();
      await change('all');
      const all=[read(),marked()];
      const row=document.querySelector('[data-pair="usdm:MUUSDT"]');
      const warnings=()=>[...document.querySelectorAll('.binance-pair-name .binance-spread:last-child')]
        .filter(icon=>icon.querySelector('svg').getBoundingClientRect().width===16)
        .map(icon=>[icon.closest('tr').dataset.pair,icon.previousElementSibling.classList.contains('binance-tradfi'),
          icon.classList.contains('text-red-600'),icon.title.split('\\n')[0]]);
      const spreads=warnings();
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      stub(chartApi,'bars',q=>{
        const [,market,symbol]=q.symbol.split(':'),end=Math.floor(Date.now()/300000)*300000;
        return {symbol:{...infos[0],id:q.symbol,symbol,market,timeframes:['5m']},timeframe:q.timeframe,source:'test',
          bars:Array.from({length:288},(_,i)=>({time:end-(287-i)*300000,closeTime:end-(286-i)*300000,
            open:100,high:103,low:98,close:101,volume:10,closed:i<287}))};
      });
      row.click();await wait(()=>document.querySelector('.market-chart'));
      await wait(()=>document.querySelector('.market-chart').__vueParentComponent.exposed.isReady());
      row.querySelector('[data-market="spot"]').click();await wait(()=>calls.bars>=2);
      const charts=requests.bars.map(([q])=>q.symbol);
      return {initial,tradfi,spot,found,unfiltered,all,compact:marked(),spreads,compactSpreads:warnings(),charts,queries:requests.getBinanceMarketScores.map(([q])=>[q.asset_class,q.since]),errors};
    `)
    const spreads=[['usdm:MUUSDT',true,true,'价差异常 · 合约比现货低 16.00%'],['usdm:BTCUSDT',false,false,'合约比现货高 5.00%']]
    assert.deepEqual(result,{initial:['crypto',['usdm:BTCUSDT']],tradfi:['usdm:MUUSDT','usdm:XAUUSDT'],
      spreads,compactSpreads:spreads,
      spot:[['spot:MUBUSDT'],['spot:MUBUSDT']],found:[['usdm:MUUSDT'],['usdm','spot']],
      unfiltered:['usdm:RIVNUSDT','usdm:MUUSDT','usdm:XAUUSDT'],
      all:[['usdm:RIVNUSDT','usdm:MUUSDT','usdm:BTCUSDT','usdm:XAUUSDT'],['usdm:RIVNUSDT','usdm:MUUSDT','usdm:XAUUSDT']],
      compact:['usdm:RIVNUSDT','usdm:MUUSDT','usdm:XAUUSDT'],
      charts:['binance:usdm:MUUSDT','binance:spot:MUBUSDT'],
      queries:[['crypto',0],['tradfi',0],['all',0]],errors:[]})
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance pairs use perpetual filters and scores while keeping the original spot quotes and chart units',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    const state=await page.evaluate(`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      const items=[['HOME','spot',8],['HOME','usdm',2],['PEPE','spot',12],['1000PEPE','usdm',-9],
        ['GAP','spot',12],['GAP','usdm',-9],['SLOW','spot',10],['SLOW','usdm',-7]]
        .map(([base,market,price_change_pct])=>({symbol:base+'USDT',market,quote_asset:'USDT',price_change_pct}));
      Object.assign(items[2],{last_price:0.00123,low_volume:true,coarse_tick:true});
      items.push({...items[0],symbol:'IMXUSDT'},{...items[1],symbol:'IMXUSDT',price_change_pct:-8,coarse_tick:true});
      const contract_by_spot={HOMEUSDT:'HOMEUSDT',PEPEUSDT:'1000PEPEUSDT',GAPUSDT:'GAPUSDT',SLOWUSDT:'SLOWUSDT',IMXUSDT:'IMXUSDT'};
      stub(binanceMarketApi,'getBinanceMarketPairs',{items,contract_by_spot,updated_at:Date.now()});
      stub(binanceMarketApi,'getBinanceMarketScores',{revision:1,reset:true,pending:0,unavailable:[],
        items:[{...items[3],change_5m_pct:-1.23,natural_score:74,momentum_score:82,verdict:'继续跟踪'}],
        illiquid:['usdm:GAPUSDT'],turnover_comparisons:{
          'usdm:1000PEPEUSDT':{ratio:1.57,threshold_usdt:200000,below_normal:false},
          'usdm:SLOWUSDT':{ratio:0.3,threshold_usdt:300000,below_normal:true}
        }});
      await visit('/indicators/binance-market');
      const read=()=>[...document.querySelectorAll('#binance-panel-monitor .market-row-clickable')]
        .map(row=>[row.dataset.pair,row.querySelectorAll('.binance-venue').length]);
      const filtered=read();
      const markets=document.querySelectorAll('#binance-filters [aria-label="全部市场"] button');
      markets[1].click();await settle();
      const row=document.querySelector('#binance-panel-monitor .market-row-clickable');
      const spot=[read(),row.cells[0].textContent.includes('0.00123'),row.cells[1].textContent.trim(),
        row.querySelector('[data-label="5m"]').textContent.trim(),row.cells[7].textContent.trim(),row.cells[8].textContent.trim(),
        row.querySelector('.binance-row-status').title.includes('U 本位'),!row.querySelector('small')];
      markets[0].click();await settle();
      document.querySelector('.binance-rise-filter input').click();await settle();
      const all=read();
      const search=document.querySelector('.binance-market-page input[type=search]');
      search.value='pepe';search.dispatchEvent(new Event('input'));await settle();
      const labels=[...document.querySelectorAll('.market-row-clickable .binance-venue')].map(button=>button.getAttribute('aria-label'));
      return {filtered,all,spot,units:labels[0].includes('1000PEPEUSDT')&&labels[1].includes('PEPEUSDT')&&!labels[1].includes('1000'),errors};
    `)
    assert.deepEqual(state,{filtered:[['usdm:1000PEPEUSDT',2]],
      spot:[[['spot:PEPEUSDT',1]],true,'+12.00%','-1.23%','74','82',true,true],
      all:[['usdm:1000PEPEUSDT',2],['usdm:HOMEUSDT',2]],units:true,errors:[]})
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

const prepareBinanceChart=prepare+`
  stub(chartApi,'bars',q=>{
    const [,market,symbol]=q.symbol.split(':'),end=Math.floor(Date.now()/300000)*300000;
    return {symbol:{...infos[0],id:q.symbol,symbol,market,timeframes:['5m']},timeframe:q.timeframe,source:'test',
      bars:Array.from({length:288},(_,i)=>({time:end-(287-i)*300000,closeTime:end-(286-i)*300000,
        open:100,high:103,low:98,close:101,volume:10,closed:i<287}))};
  });
`

test('Binance focus shows closest peers and duplicate paper risk without delaying rankings',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.viewport(1440,900);await page.evaluate(prepareBinanceChart)
    const result=await page.evaluate(`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      const {paperStore}=await import('/src/modules/personal/browserPaperStore.ts');
      const {paperPositions,portfolio,linkedGroups}=await import('/src/modules/market/binanceLinkage.ts');
      const pair=(symbol,move,market='usdm')=>({symbol,market,price_change_pct:move,quote_asset:'USDT',verdict:'优先关注'});
      const items=[pair('ETHUSDT',12),pair('ETHUSDT',12,'spot'),pair('DASHUSDT',-17),pair('ZENUSDT',9),pair('LOWUSDT',2)];
      stub(binanceMarketApi,'getBinanceMarketPairs',()=>({items,contract_by_spot:{ETHUSDT:'ETHUSDT'},updated_at:Date.now()}));
      stub(binanceMarketApi,'getBinanceMarketScores',{items:items.filter(p=>p.market==='usdm'),pending:0,revision:2,reset:true,unavailable:[]});
      stub(binanceMarketApi,'getBinanceMarketContractDetail',null);
      const order=(symbol,side)=>({state:'open',mode:'paper',symbol:{id:'binance:usdm:'+symbol},
        position:{side,quantity:2,price:10,exits:[{kind:'sl',price:9,quantity:1}]}});
      const book=[order('DASHUSDT',1),order('ZENUSDT',1),{...order('ETHUSDT',-1),mode:'replay'}];
      paperStore.active=async()=>book;
      const shock=n=>({events:20,followed:n,average_pct:.5,opposing_trends:7,interrupted:5});
      const metric=(symbol,correlation,other)=>({key:'usdm:'+symbol,beta:correlation*2,correlation,recent:correlation,
        price:10,up:shock(other?16:9),down:shock(other?18:8),links:other?{['usdm:'+other]:.8}:{},
        peers:other?[{key:'usdm:'+other,correlation:.8,recent:.9,hourly:.82,residual:.51}]:[]});
      const data=[metric('ETHUSDT',.2),metric('DASHUSDT',.5,'ZENUSDT'),metric('ZENUSDT',.6,'DASHUSDT')];
      held.getBinanceMarketLinkage=true;
      stub(binanceMarketApi,'getBinanceMarketLinkage',{items:data,revision:10,as_of:Date.now(),failed:[],insufficient:[],pending:0});
      const rows=()=>[...document.querySelectorAll('#binance-panel-monitor .market-row-clickable')];
      await visit('/indicators/binance-market');await wait(()=>pending.getBinanceMarketLinkage?.length && rows().length===3);
      document.querySelectorAll('#binance-filters .market-filter-options button')[1].click();await settle();
      const before=rows().map(r=>r.dataset.pair);
      document.querySelector('[data-group-mode=sync]').click();
      release('getBinanceMarketLinkage');
      await wait(()=>document.querySelector('.fold-groups'));await settle();
      const labels=rows().map(r=>r.querySelector('.binance-row-status').textContent.trim());
      const badges=[document.querySelectorAll('.pair-group').length,document.querySelectorAll('.binance-btc').length,
        document.querySelectorAll('.pair-held').length,document.querySelector('.paper-risk summary').textContent.includes('44.00 U')];
      const riskPanel=document.querySelector('.paper-risk');
      riskPanel.open=true;const budget=riskPanel.querySelector('input');
      budget.value='1';budget.dispatchEvent(new Event('input'));await settle();
      const exceeded=riskPanel.querySelector('summary').textContent.includes('超预算') &&
        riskPanel.querySelector('.excess')?.textContent.includes('2.00 U / 1.00 U') && riskPanel.textContent.includes('仅部分覆盖');
      riskPanel.open=false;
      document.querySelector('th:nth-child(7) button').click();await settle();
      const sorted=rows().map(r=>r.dataset.pair);
      rows()[1].querySelector('.link-status').click();await wait(()=>document.querySelector('.binance-details-toggle'));
      const preview=[document.querySelector('.is-selected')?.dataset.pair,document.querySelector('#binance-chart-dialog-title').textContent,
        document.querySelector('.is-selected .link-status').ariaPressed,!document.querySelector('.link-detail')];
      document.querySelector('.binance-details-toggle').click();await wait(()=>document.querySelector('.link-detail'));
      document.querySelector('.fold-groups').click();await settle();
      const folded=[rows().length,document.querySelector('.is-selected')?.dataset.pair,document.querySelector('.link-detail').textContent.includes('5/7')];
      document.querySelector('.link-detail button').click();await settle();
      const peer=[document.querySelector('.is-selected')?.dataset.pair,document.querySelector('#binance-chart-dialog-title').textContent];
      const select=document.querySelector('.linkage-filter');select.value='independent';select.dispatchEvent(new Event('change'));await settle();
      const filtered=rows().map(r=>r.dataset.pair);
      const positions=paperPositions([...book,order('ETHUSDT',-1)]);
      const map=new Map(data.map(d=>[d.key,d]));
      const risk=portfolio(positions,map);
      positions[1].side=-1;
      const totals=[risk.exposure,risk.risk,risk.uncovered,risk.groups.length,portfolio(positions,map).groups.length];
      const chain=linkedGroups(['A','B','C'],new Map([['A',{links:{B:.8}}],['B',{links:{A:.8,C:.9}}],['C',{links:{B:.9}}]]));
      return {before,labels,badges,exceeded,sorted,preview,folded,peer,filtered,totals,chain,calls:calls.getBinanceMarketLinkage,keys:requests.getBinanceMarketLinkage[0][0].keys.sort(),errors};
    `)
    assert.deepEqual(result,{before:['usdm:DASHUSDT','usdm:ETHUSDT','usdm:ZENUSDT'],labels:['ZEN · 0.80','','DASH · 0.80'],
      badges:[2,0,2,true],exceeded:true,sorted:['usdm:ZENUSDT','usdm:DASHUSDT','usdm:ETHUSDT'],folded:[2,'usdm:DASHUSDT',true],
      preview:['usdm:DASHUSDT','ZENUSDT','true',true],peer:['usdm:DASHUSDT','DASHUSDT'],filtered:['usdm:ETHUSDT'],totals:[36,2,3,1,0],chain:[['A','B']],calls:1,
      keys:['usdm:DASHUSDT','usdm:ETHUSDT','usdm:ZENUSDT'],errors:[]})
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance focus compares peers inside the shortlist and keeps group controls visible without strong links',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.viewport(1440,900)
    const fixture=prepareBinanceChart+`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      const items=['FIGHT','JTO','STEEM','ASTR','ALT'].map((base,i)=>({
        symbol:base+'USDT',market:'usdm',quote_asset:'USDT',price_change_pct:14-i,verdict:i===4?'继续跟踪':'优先关注'}));
      const keys=items.map(x=>'usdm:'+x.symbol);
      stub(binanceMarketApi,'getBinanceMarketPairs',{items,updated_at:Date.now()});
      stub(binanceMarketApi,'getBinanceMarketScores',{items,pending:0,revision:2,reset:true,unavailable:[]});
      stub(binanceMarketApi,'getBinanceMarketContractDetail',null);
      const shock={events:20,followed:19,average_pct:.5,opposing_trends:7,interrupted:5};
      const peer=(i,c,recent=.53)=>({key:keys[i],correlation:c,recent,hourly:.63,residual:.30});
      const peers=[[peer(1,.65,.12),peer(2,.07)],[peer(0,.65,.12),peer(2,.55),peer(3,.54)],[peer(1,.55),peer(3,.54)],[peer(2,.54),peer(1,.54)]];
      const shape=(i,offset)=>({key:keys[i],correlation:.90,detrended:.79,offset_minutes:offset});
      const shapes=[[shape(1,-35)],[shape(0,35),{...shape(2,0),correlation:.82}],[{...shape(1,0),correlation:.82}],[]];
      // Leave the non-focus row pending. Focus peers should already be usable.
      stub(binanceMarketApi,'getBinanceMarketLinkage',q=>({revision:10,as_of:Date.now(),failed:[],insufficient:[],pending:q.keys.includes(keys[4])?1:0,
        items:q.keys.filter(key=>key!==keys[4]).map(key=>({key,correlation:.41,recent:.41,beta:.9,price:10,up:shock,down:shock,links:{},
          shapes:q.shapes?shapes[keys.indexOf(key)]:[],
          peers:q.keys.includes(keys[4])?[peer(4,.64)]:peers[keys.indexOf(key)]}))}));
      window.get=q=>document.querySelector('.binance-market-page '+q);
      window.pair=()=>[get('.is-selected')?.dataset.pair,get('#binance-chart-dialog-title')?.textContent];
      window.chartMarket=()=>{
        const preview=get('.market-chart')?.__vueParentComponent.exposed;
        return preview?.isReady() && preview.chart.value.market.symbol;
      };
      await visit('/indicators/binance-market');await wait(()=>calls.getBinanceMarketLinkage);
    `
    await page.evaluate(fixture)
    const result=await page.evaluate(`
      const names=()=>[...document.querySelectorAll('#binance-panel-monitor .market-row-clickable')].map(row=>row.dataset.pair);
      get('#binance-filters .market-filter-options button:nth-child(2)').click();
      await wait(()=>get('.group-row'));await settle();
      const shapeView=[get('[data-group-mode=shape]').ariaPressed,get('.group-row').getAttribute('aria-label'),
        get('[data-pair="usdm:FIGHTUSDT"] .link-status').textContent.trim(),!get('[data-pair="usdm:STEEMUSDT"] .pair-group')];
      get('.market-row-clickable').click();await wait(()=>get('.binance-inline-chart'));await settle();
      get('.binance-details-toggle').click();await wait(()=>get('.focus-peers'));
      shapeView.push([...get('.focus-peers tbody tr').children].map(cell=>cell.textContent.trim()));
      get('.group-row').click();await settle();
      get('.is-selected .link-status').click();await wait(()=>chartMarket()==='opentrading:binance:usdm:JTOUSDT');
      shapeView.push(pair(),names());
      get('.is-selected .binance-symbol').click();await settle();
      get('[data-group-mode=sync]').click();await settle();
      const group=[get('.group-row').getAttribute('aria-label'),get('[data-pair="usdm:JTOUSDT"] .link-status').textContent.trim(),
        !get('.binance-btc'),!get('.group-row.strong')];
      const weak=[get('.is-selected .binance-row-status').textContent.trim(),!!get('.is-selected .link-status'),!!get('.focus-peers')];
      get('.group-row').click();await settle();
      const isolated=[names(),get('.is-selected')?.dataset.pair,get('.group-row').ariaPressed,
        get('.focus-groups').scrollWidth<=get('.focus-groups').clientWidth,!get('.pair-group')];
      await wait(()=>get('.focus-peers'));await settle();
      const shown=[...get('.focus-peers').querySelectorAll('button')].map(b=>b.textContent);
      const first=get('.focus-peers').getBoundingClientRect().top < get('.link-metrics').getBoundingClientRect().top;
      get('.focus-peers button').click();await settle();
      await wait(()=>chartMarket()==='opentrading:binance:usdm:STEEMUSDT');
      const selected=pair();
      get('.is-selected .binance-symbol').click();await settle();const back=pair();
      get('.group-back').click();await settle();const all=names();
      const search=get('input[type=search]');search.value='FIGHT';search.dispatchEvent(new Event('input'));await settle();
      const projections=requests.getBinanceMarketLinkage.map(([q])=>q.keys).filter(keys=>keys.length===4);
      const empty=get('.group-status').textContent.includes('不足 2 只');
      search.value='';search.dispatchEvent(new Event('input'));await settle();
      get('[data-pair="usdm:JTOUSDT"] .link-status').click();await settle();
      return {shapeView,group,weak,shown,isolated,first,selected,back,all,empty,projections,errors};
    `)
    const members=['usdm:JTOUSDT','usdm:STEEMUSDT','usdm:ASTRUSDT'], all=['usdm:FIGHTUSDT',...members]
    assert.deepEqual(result,{group:['同步 1 · JTO · STEEM · ASTR','STEEM · 0.55',true,true],weak:['',false,false],shown:['STEEM','ASTR'],
      shapeView:['true','形态 1 · FIGHT · JTO','JTO · 0.90',true,['JTO','+0.90','+0.79','早 35 分'],['usdm:FIGHTUSDT','JTOUSDT'],all.slice(0,2)],
      isolated:[members,'usdm:JTOUSDT','true',true,true],first:true,selected:['usdm:JTOUSDT','STEEMUSDT'],back:['usdm:JTOUSDT','JTOUSDT'],all,empty:true,projections:[all],errors:[]})
    await page.navigate(session.origin+'/__tests__/blank');await page.evaluate(fixture)
    const restored=await page.evaluate(`
      await wait(()=>get('.is-selected .link-status') && chartMarket());
      const state=[...pair(),chartMarket()];
      get('.binance-stepper button:last-child').click();await settle();
      return {state,next:pair(),mode:get('[data-group-mode=sync]').ariaPressed,errors};
    `)
    assert.deepEqual(restored,{state:['usdm:JTOUSDT','STEEMUSDT','opentrading:binance:usdm:STEEMUSDT'],next:['usdm:STEEMUSDT','STEEMUSDT'],mode:'true',errors:[]})
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance market keeps the ranked row in view and switches the inline 5m chart by market and keyboard',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.viewport(1440,900);await page.evaluate(prepareBinanceChart)
    const result=await page.evaluate(`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      const items=Array.from({length:150},(_,i)=>({symbol:'DEMO'+i+'USDT',market:'spot',quote_asset:'USDT',price_change_pct:i+6}));
      items[113].symbol='BTCUSDT';items[113].market='usdm';items[114].symbol='ETHUSDT';
      items.unshift({...items[113],market:'spot',price_change_pct:999});
      stub(binanceMarketApi,'getBinanceMarketPairs',{items,updated_at:Date.now()});
      stub(binanceMarketApi,'getBinanceMarketScores',{items:[],revision:1,pending:150,reset:false,unavailable:[]});
      stub(binanceMarketApi,'getBinanceMarketContractDetail',null);
      await visit('/indicators/binance-market');
      // Reproduce the taller full-width ranking header seen with some platform
      // fonts/translations. The compact chart layout removes that height.
      const headerStyle=document.createElement('style');
      headerStyle.textContent='.market-workspace:not(.has-chart) #binance-panel-monitor .app-panel-header { min-height: 112px; }';
      document.head.append(headerStyle);await settle();
      const get=selector=>document.querySelector('.binance-market-page '+selector);
      const rows=()=>[...document.querySelectorAll('#binance-panel-monitor tbody .market-row-clickable')];
      const sort=get('th:nth-child(2) button');sort.click();await settle();sort.click();await settle();
      const scroller=get('.app-table-scroll');
      scroller.scrollTop=scroller.scrollHeight;await wait(()=>rows().length===150);
      const first=rows()[112];first.scrollIntoView({block:'center'});await settle();
      const priority=()=>requests.getBinanceMarketScores.at(-1)[0].priority?.split(',')||[];
      await wait(()=>priority().includes(first.dataset.pair));
      const before=first.getBoundingClientRect().top,beforeViewportTop=scroller.getBoundingClientRect().top;
      first.click();await settle();
      await wait(()=>priority()[0]===first.dataset.pair);
      const preview=()=>get('.market-chart')?.__vueParentComponent.exposed;
      await wait(()=>preview()?.isReady());await settle();
      const chart=preview().chart.value;
      const left=scroller.getBoundingClientRect(),right=get('.binance-chart-plot').getBoundingClientRect();
      const headerMoved=Math.abs(scroller.getBoundingClientRect().top-beforeViewportTop)>40;
      const panel=get('[aria-labelledby="binance-chart-dialog-title"]');
      const toolbar=get('.binance-chart-toolbar'),tools=get('.binance-chart-tools');
      const activePeriod=toolbar.querySelector('.binance-periods button[aria-pressed=true]');
      const controls=[get('.binance-stepper'),activePeriod,get('.vela-widget-style'),get('.binance-chart-close')];
      const midpoints=controls.map(node=>node.getBoundingClientRect().top+node.offsetHeight/2);
      const singleRow=[activePeriod.textContent.trim(),controls.every(node=>node.offsetWidth>0&&toolbar.contains(node)),
        Math.max(...midpoints)-Math.min(...midpoints)<2,tools.scrollWidth<=tools.clientWidth+1];
      const opened=[panel.getAttribute('role'),!panel.hasAttribute('aria-modal'),left.right<right.left,right.width>left.width,right.height>450,
        first.isConnected,first.classList.contains('is-selected'),Math.abs(first.getBoundingClientRect().top-before)<40];
      const shortcut=label=>[...get('.cw-indicator-shortcuts').querySelectorAll('button')].find(button=>button.textContent===label);
      const studies=()=>chart.indicators().filter(handle=>handle.visible).map(handle=>handle.nativeType).sort();
      const shortcuts=[studies(),chart.panes.list().length,shortcut('MA').offsetWidth>0,shortcut('VOL').ariaPressed];
      for(const label of ['MA','EMA','VOL'])shortcut(label).click();
      await settle();
      shortcuts.push(studies(),chart.panes.list().length,shortcut('EMA').ariaPressed,shortcut('VOL').ariaPressed);
      const oldSettings={state:preview().workspace.value.getState()};
      localStorage.setItem('opentrading:preferences:market-chart:live:binance:spot:ETHUSDT',JSON.stringify(oldSettings));
      shortcut('VOL').click();await settle();
      shortcuts.push(studies(),chart.panes.list().length);
      const key=async key=>{document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}));await settle()};
      held.bars=true;await key('ArrowDown');
      const contract=[get('.is-selected').dataset.pair,requests.bars.at(-1)[0].symbol,calls.getBinanceMarketContractDetail||0];
      held.bars=false;get('.binance-stepper button:last-child').click();await settle();
      await wait(()=>preview().isReady()&&chart.market.symbol.includes('ETHUSDT'));release('bars');await settle();
      shortcuts.push(studies(),chart.panes.list().length,shortcut('VOL').ariaPressed);
      const switched=[get('.is-selected').dataset.pair,chart===preview().chart.value,chart.market.symbol.endsWith(':spot:ETHUSDT'),
        get('#binance-chart-dialog-title').textContent.trim(),requests.bars.map(([q])=>q.timeframe)];
      rows()[114].click();await settle();await key('ArrowUp');await settle();
      const back=get('.is-selected').dataset.pair;
      const venues=[];
      for(const selector of ['[data-market=spot]','[data-market=usdm]','[data-market=spot]','.binance-symbol']){
        get('.is-selected '+selector).click();await settle();await wait(()=>preview().isReady());
        venues.push([requests.bars.at(-1)[0].symbol,get('.is-selected .binance-venue[aria-pressed=true]').dataset.market]);
      }
      get('.binance-details-toggle').click();await wait(()=>calls.getBinanceMarketContractDetail===1);
      get('.is-selected button').focus();await key('Escape');
      const restored=[!!get('.binance-inline-chart'),get('th[aria-sort]').getAttribute('aria-sort'),rows()[113].contains(document.activeElement),
        scroller.scrollTop>0,rows()[113].getBoundingClientRect().bottom<innerHeight,rows().length];
      return {opened,headerMoved,singleRow,shortcuts,contract,switched,back,venues,restored,errors};
    `)
    assert.deepEqual(result,{opened:['region',true,true,true,true,true,true,true],headerMoved:true,contract:['usdm:BTCUSDT','binance:usdm:BTCUSDT',0],
      singleRow:['5m',true,true,true],
      shortcuts:[[],1,true,'false',['ema','sma','volume'],2,'true','true',['ema','sma'],1,['ema','sma'],1,'false'],
      venues:['spot','usdm','spot','usdm'].map(market=>['binance:'+market+':BTCUSDT',market]),
      switched:['spot:ETHUSDT',true,true,'ETHUSDT',['5m','5m','5m']],back:'usdm:BTCUSDT',
      restored:[false,'ascending',true,true,true,150],errors:[]})
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance restores the chart before rankings arrive and keeps indicator selection across symbols and reloads',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  const fixture=prepare+`
    const items=Array.from({length:125},(_,i)=>({symbol:'TEST'+i+'USDT',market:'usdm',quote_asset:'USDT',price_change_pct:150-i}));
    const btc={...items[0],symbol:'TESTBTCUSDT',price_change_pct:-4};
    items.push(btc,{...btc,market:'spot'});
    stub(market.binanceMarketApi,'getBinanceMarketPairs',{items,updated_at:Date.now()});
    stub(chartApi,'bars',q=>{
      const [,market,symbol]=q.symbol.split(':'),step=q.timeframe==='1h'?3600000:300000,end=Math.floor(Date.now()/step)*step;
      return {symbol:{...infos[0],id:q.symbol,symbol,market,timeframes:['5m','1h']},timeframe:q.timeframe,source:'test',
        bars:Array.from({length:288},(_,i)=>({time:end-(287-i)*step,closeTime:end-(286-i)*step,
          open:100,high:103,low:98,close:101,volume:10,closed:i<287}))};
    });
    window.get=selector=>document.querySelector('.binance-market-page '+selector);
    window.preview=()=>get('.market-chart')?.__vueParentComponent.exposed;
    window.ema=()=>[...get('.cw-indicator-shortcuts').querySelectorAll('button')].find(b=>b.textContent==='EMA');
    window.studies=()=>preview().chart.value.indicators().filter(h=>h.visible).map(h=>h.nativeType);
    window.selected=()=>get('.is-selected .binance-venue[aria-pressed=true]');
  `
  const reload=async()=>{await page.navigate(session.origin+'/__tests__/blank');await page.evaluate(fixture)}
  try {
    await page.viewport(1440,900);await page.evaluate(fixture)
    await page.evaluate(`
      await visit('/indicators/binance-market');
      get('.binance-rise-filter input').click();await settle();
      const search=get('input[type=search]');search.value='TEST';search.dispatchEvent(new Event('input'));await settle();
      const list=get('.app-table-scroll');list.scrollTop=list.scrollHeight;
      await wait(()=>get('[data-pair="usdm:TESTBTCUSDT"]'));
      get('[data-pair="usdm:TESTBTCUSDT"] [data-market=spot]').click();
      await wait(()=>preview()?.isReady());
      [...get('.binance-periods').querySelectorAll('button')].find(b=>b.textContent==='1h').click();
      await wait(()=>preview().chart.value.market.timeframe==='60'&&preview().isReady());await settle();
      const state=preview().workspace.value.getState();
      localStorage.setItem('opentrading:preferences:market-chart:live:binance:usdm:TEST0USDT',JSON.stringify({state}));
      ema().click();await settle();
    `)
    await reload()
    const restored=await page.evaluate(`
      held.getBinanceMarketPairs=true;
      await visit('/indicators/binance-market');await wait(()=>preview()?.isReady());await settle();
      const opened=[get('#binance-chart-dialog-title').textContent.trim(),preview().chart.value.market.symbol,
        get('.binance-periods button[aria-pressed=true]').textContent,get('input[type=search]').value,
        get('.binance-rise-filter input').checked,studies(),requests.bars[0][0].timeframe];
      release('getBinanceMarketPairs');await wait(()=>selected());await settle();
      const row=get('.is-selected').getBoundingClientRect(),list=get('.app-table-scroll').getBoundingClientRect();
      const position=[selected().dataset.market,row.top>=list.top-1&&row.bottom<=list.bottom+1];
      get('[data-pair="usdm:TEST0USDT"]').click();await settle();await wait(()=>preview().isReady());
      const switched=[preview().chart.value.market.symbol,studies(),ema().ariaPressed];
      ema().click();await settle();
      get('[data-pair="usdm:TESTBTCUSDT"] [data-market=spot]').click();await settle();await wait(()=>preview().isReady());
      return {opened,position,switched,off:studies(),errors};
    `)
    assert.deepEqual(restored,{opened:['TESTBTCUSDT','opentrading:binance:spot:TESTBTCUSDT','1h','TEST',false,['ema'],'1h'],
      position:['spot',true],switched:['opentrading:binance:usdm:TEST0USDT',['ema'],'true'],off:[],errors:[]})
    await reload()
    assert.deepEqual(await page.evaluate(`
      await visit('/indicators/binance-market');await wait(()=>preview()?.isReady());await settle();
      const off=studies();get('.binance-chart-close').click();await settle();return [off,errors];
    `),[[],[]])
    await reload()
    assert.deepEqual(await page.evaluate(`
      await visit('/indicators/binance-market');await wait(()=>get('.market-row-clickable'));await settle();
      return [!!preview(),calls.bars||0,errors];
    `),[false,0,[]])
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance market scores only moves beyond the active threshold even when viewing all pairs',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      const up={symbol:'ABCUSDT',market:'spot',quote_asset:'USDT',price_change_pct:7};
      const down={...up,symbol:'XYZUSDT',market:'usdm',price_change_pct:-9};
      const quiet={symbol:'ETHUSDT',market:'spot',quote_asset:'USDT',price_change_pct:-1};
      const empty={...up,symbol:'NEWUSDT',price_change_pct:2};
      stub(binanceMarketApi,'getBinanceMarketPairs',{items:[up,down,quiet,empty],updated_at:Date.now()});
      const positive={...up,natural_score:65,momentum_score:41,verdict:'继续跟踪'};
      const negative={...down,natural_score:96,momentum_score:88,momentum_ok:true,verdict:'优先关注'};
      stub(binanceMarketApi,'getBinanceMarketScores',({since,min_change_pct})=>{
        if(min_change_pct===8)return {revision:9,reset:true,pending:0,items:[negative],unavailable:[]};
        if(min_change_pct===1)return {revision:10,reset:true,pending:0,items:[positive,negative],unavailable:['spot:NEWUSDT']};
        return since===0 ?{revision:5,reset:true,pending:1,items:[positive],unavailable:[]}
          :{revision:8,reset:false,pending:0,items:[negative],unavailable:[]};
      });
      held.getBinanceMarketScores=true;
      await visit('/indicators/binance-market');
      const read=()=>[...document.querySelectorAll('#binance-panel-monitor .market-row-clickable')].map(row=>[...row.cells].slice(-3).map(td=>td.textContent.trim()));
      const first=read();
      release('getBinanceMarketScores');await settle();const partial=read();
      document.querySelector('.binance-rise-filter input').click();await settle();
      const expanded=read();
      await wait(()=>calls.getBinanceMarketScores===2);await settle();
      const complete=read();
      const edit=async value=>{
        const input=document.querySelector('.binance-rise-filter input[type=number]');
        input.value=value;input.dispatchEvent(new Event('input'));
        await wait(()=>requests.getBinanceMarketScores.at(-1)[0].min_change_pct===value);await settle();
        return read();
      };
      const tighter=await edit(8),wider=await edit(1);
      return {first,partial,expanded,complete,tighter,wider,requests:requests.getBinanceMarketScores.map(([q])=>[q.since,q.min_change_pct]),
        priority:requests.getBinanceMarketScores[0][0].priority,reads:calls.getBinanceMarketPairs,errors};
    `)
    const pending=['--','--','计算中'],up=['65','41','继续跟踪'],down=['96','88','优先关注'],quiet=['--','--','--']
    assert.deepEqual(result,{first:[pending,pending],partial:[pending,up],expanded:[pending,up,quiet,quiet],complete:[down,up,quiet,quiet],
      tighter:[down],wider:[down,up,['--','--','数据不足']],requests:[[0,5],[5,5],[0,8],[0,1]],
      priority:'usdm:XYZUSDT,spot:ABCUSDT',reads:1,errors:[]})
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance market filters thin markets before scoring and shows 5m data for liquid pairs',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      const pair={symbol:'BTCUSDT',market:'spot',quote_asset:'USDT',price_change_pct:7};
      const items=[pair,{...pair,symbol:'GAPUSDT',price_change_pct:-8},{...pair,symbol:'THINUSDT',price_change_pct:50,low_volume:true},
        {...pair,symbol:'SLOWUSDT',price_change_pct:-9,quote_volume:300000},
        {...pair,symbol:'COARSEUSDT',price_change_pct:10,coarse_tick:true}];
      stub(binanceMarketApi,'getBinanceMarketPairs',{items,updated_at:Date.now()});
      stub(binanceMarketApi,'getBinanceMarketPage',{monitor:{items:[{...pair,change_15m_pct:45,verdict:'优先关注'}],updated_at:Date.now()}});
      stub(binanceMarketApi,'getBinanceMarketScores',{revision:2,reset:true,items:[{...pair,change_5m_pct:0.62,change_1h_pct:-1.1,verdict:'继续跟踪'}],
        turnover_comparisons:{
          'spot:BTCUSDT':{days:30,median_quote_volume:1000000,ratio:1.63,threshold_usdt:500000,below_normal:false},
          'spot:SLOWUSDT':{days:30,median_quote_volume:800000,ratio:0.375,threshold_usdt:400000,below_normal:true}
        },illiquid:['spot:GAPUSDT'],unavailable:[],pending:0});
      await visit('/indicators/binance-market');
      const rows=()=>[...document.querySelectorAll('#binance-panel-monitor .market-row-clickable')];
      const control=document.querySelector('#binance-filters label.binance-rise-filter input');
      const toggle=document.querySelector('.binance-metrics-toggle');
      const expanded=[rows()[0].cells.length,rows()[0].cells[11].textContent.trim(),calls.getBinanceMarketPage||0,
        toggle.getAttribute('aria-expanded'),document.querySelectorAll('#binance-panel-monitor th').length];
      const visible=[control.checked,rows().length,rows()[0].textContent.includes('+0.62%'),rows()[0].textContent.includes('45.00%'),
        [...document.querySelectorAll('#binance-panel-monitor th')].map(th=>th.textContent.trim()).includes('5m'),
        rows()[0].querySelector('small[title*="500,000"]')?.textContent.trim()];
      document.querySelector('#binance-panel-monitor th:nth-child(3) button').click();await settle();
      toggle.click();await settle();
      const collapsed=[rows()[0].cells.length,document.querySelector('#binance-panel-monitor th[aria-sort]')?.ariaSort];
      control.click();await settle();
      return {expanded,visible,collapsed,all:rows().map(row=>row.cells[row.cells.length-1].textContent.trim()),
        priority:requests.getBinanceMarketScores[0][0].priority,errors};
    `)
    assert.deepEqual(result,{expanded:[12,'继续跟踪',0,'true',12],visible:[true,1,true,false,true,'1.63×'],collapsed:[3,'other'],
      all:['成交额不足','最小跳动过大','成交额低于历史门槛','流动性低','继续跟踪'],
      priority:'spot:SLOWUSDT,spot:GAPUSDT,spot:BTCUSDT',errors:[]})
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('Binance market combines both ends of each board with monitor results in one sortable list',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context(),{evaluateTimeout:30000})
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    const result=await page.evaluate(`
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      localStorage.setItem('opentrading:preferences:binance-market-view',JSON.stringify({activeView:'rankings',activeRank:'spot'}));
      const btc={symbol:'BTCUSDT',price_change_pct:9,quote_volume:100,funding_rate_pct:null};
      const eth={symbol:'ETHUSDT',price_change_pct:-12,quote_volume:500};
      const perp={...btc,price_change_pct:15,oi_change_24h_pct:6,funding_rate_pct:-0.01};
      const sol={symbol:'SOLUSDT',price_change_pct:3,quote_volume:55,oi_change_24h_pct:-4,funding_rate_pct:0.02};
      stub(binanceMarketApi,'getBinanceMarketPairs',{items:[btc,eth,perp,sol].map((item,i)=>({...item,quote_asset:'USDT',market:i<2?'spot':'usdm'})),updated_at:Date.now()});
      stub(binanceMarketApi,'getBinanceMarketScores',({since})=>since
        ? {revision:2,reset:false,pending:0,oi_pending:0,oi_changes:{BTCUSDT:6,SOLUSDT:-4},unavailable:[],items:[]}
        : {revision:2,reset:true,pending:0,oi_pending:2,unavailable:[],items:[{...perp,market:'usdm',verdict:'继续跟踪'}]});
      await visit('/indicators/binance-market');
      await wait(()=>calls.getBinanceMarketScores===2);await settle();
      const get=selector=>document.querySelector('.binance-market-page '+selector);
      const rows=()=>[...document.querySelectorAll('#binance-panel-monitor .market-row-clickable')];
      const names=()=>rows().map(row=>row.querySelector('button').textContent.trim());
      const sortBy=async n=>{get('th:nth-child('+n+') button').click();await settle();return names()[0]};
      get('input[type=checkbox]').click();await settle();
      const initial=names(),tabs=!!get('[role=tablist]'),tableCount=document.querySelectorAll('.binance-market-page table').length;
      const cell=rows()[0].cells[0],icons=[...cell.querySelectorAll('.binance-venue svg')];
      const markets=icons.map((svg,i)=>{
        const button=svg.closest('button'),name=cell.querySelector('.binance-symbol span').getBoundingClientRect();
        const icon=icons[i].getBoundingClientRect(),price=cell.lastElementChild.getBoundingClientRect();
        return [button.title,button.getAttribute('aria-label').includes(button.title),
          name.left===price.left,icon.left>name.right&&icon.width<=16&&icon.width>0];
      });
      const distinct=icons[0].innerHTML!==icons[1].innerHTML
        &&getComputedStyle(icons[0]).fill!==getComputedStyle(icons[1]).fill
        &&icons.every(icon=>getComputedStyle(icon.querySelector('path')).stroke!=='none');
      const merged=rows()[0].textContent.includes('+15.00%')&&rows()[0].textContent.includes('+6.00%')&&rows()[0].textContent.includes('继续跟踪');
      const leaders=[];
      for(const n of [2,2,3,4,4,5,5])leaders.push(await sortBy(n));
      const lastFunding=rows().at(-1).querySelector('td:nth-child(4)').textContent.trim();
      get('[aria-label="全部市场"] button:nth-child(2)').click();await settle();
      const spot=[names(),document.querySelectorAll('.binance-market-page thead button').length,get('th[aria-sort]')?.ariaSort];
      get('input[type=checkbox]').click();await settle();const limited=names();
      get('.binance-clear-filters').click();await settle();
      const search=get('input[type=search]');search.value='btc';search.dispatchEvent(new Event('input'));await settle();
      const searched=names();get('.binance-clear-filters').click();await settle();
      rows()[1].click();await settle();
      const select=get('.binance-sort'),magnitude=[names(),select.selectedOptions[0].textContent];
      select.selectedIndex=3;select.dispatchEvent(new Event('change'));await settle();
      const split=[names()[0],select.offsetWidth>0,!!get('.is-selected .binance-pair-name svg'),!!get('.app-layout-switch')];
      return {initial,tabs,tableCount,markets,distinct,merged,leaders,lastFunding,spot,limited,searched,magnitude,split,calls:calls.getBinanceMarketPage||0,errors};
    `)
    assert.deepEqual(result,{initial:['BTCUSDT','ETHUSDT','SOLUSDT'],tabs:false,tableCount:1,merged:true,
      markets:[['U 本位',true,true,true],['现货',true,true,true]],distinct:true,
      leaders:['BTCUSDT','ETHUSDT','ETHUSDT','SOLUSDT','BTCUSDT','BTCUSDT','SOLUSDT'],lastFunding:'--',
      spot:[['ETHUSDT','BTCUSDT'],4,'other'],limited:['ETHUSDT','BTCUSDT'],searched:['BTCUSDT'],
      magnitude:[['BTCUSDT','ETHUSDT','SOLUSDT'],'涨跌幅绝对值 ↓'],split:['ETHUSDT',true,true,false],calls:0,errors:[]})
    await page.viewport(390,830)
    const mobile=await page.evaluate(`
      await settle();
      const panel=document.querySelector('.binance-inline-chart').getBoundingClientRect();
      const list=document.querySelector('#binance-panel-monitor').getBoundingClientRect();
      const stacked=panel.bottom<=list.top&&panel.height>=300&&list.height>=160;
      const close=document.querySelector('.binance-chart-close'),box=close.getBoundingClientRect();
      const reachable=box.right<=panel.right&&box.top>=panel.top&&close.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
      close.click();await settle();
      const select=document.querySelector('.binance-sort');
      select.selectedIndex=2;select.dispatchEvent(new Event('change'));await settle();
      return [stacked,reachable,select.offsetWidth>0,document.querySelector('.market-row-clickable button')?.textContent.trim(),document.documentElement.scrollWidth<=innerWidth,errors];
    `)
    assert.deepEqual(mobile,[true,true,true,'ETHUSDT',true,[]])
  } finally {await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

test('page setting preferences survive navigation and a full browser reload, including snapshots older than 30 days',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  const fixtures=`
    const workbench=await researchApi.getWorkbench();
    stub(researchApi,'getWorkbench',{...workbench,watchlists:[...workbench.watchlists,{id:'w2',name:'Second',version:1,archivedAt:null}],items:[...workbench.items,{...workbench.items[0],id:'i2',watchlistId:'w2',symbol:'ETH/USDT'}]});
    stub(researchApi,'listScreeners',{items:[{id:'s1',name:'Saved screen',version:1,filters:{market:'spot',symbols:[],includeWeb3:false}}]});
    stub(researchApi,'listScreenerRuns',{items:[]});
  `
  const cases=[
    {name:'AssetObservation',values:{basis:'close',range:'1y',rightOpen:false,rightWidth:420}},
    {name:'BinanceMarket',values:{filtersOpen:true,mode:'all',autoRefresh:false,sort:{field:'funding_rate_pct',direction:'asc'}}},
    {name:'Web3MarketRank',values:{activeView:'addresses',query:'ETH',chainId:'1',addressChainId:'1',web3KlineInterval:'4h',web3Sort:{field:'liquidity',direction:'asc'}}},
    {name:'EquityMarket',values:{search:'Apple',platform:'binance',tradingType:'perpetual',assetType:'stock',sharedOnly:false,sort:'name',pageSize:25,selectedTicker:'AAPL',detailOpen:false,filtersOpen:true}},
    {name:'MacroBitcoin',selector:'.signal-page',values:{activeGroup:'mining',pageLayout:'compact'}},
    {name:'MacroDollarLiquidity',selector:'.liquidity-page',values:{days:1095,changeDays:90}},
    {name:'ResearchWorkbench',values:{activeWatchlistId:'w2',activeItemId:'i2',activeTab:'alerts',noteForm:{kind:'review'},alertForm:{metric:'rsi',operator:'lt',cooldownMinutes:120,windows:false}}},
    {name:'TradeSignalReview',values:{filters:{symbol:'ETH',outcome:'won',source:'manual',archived:true}}},
    {name:'MarketScreeners',values:{includeArchived:true,replayAt:'2026-11-28T12:00'}},
    {name:'AssetResearch',values:{timeframe:'4h'}},
    {name:'Compare',values:{config:{symbolA:'ETH',symbolB:'BTC',days:7,timeframe:'1d'}}},
    {name:'DCA',values:{config:{symbol:'ETH/USDT',amount:222,start_date:'2026-01-01',investment_time:'18:30',strategy:'ema_deviation',strategy_params:{multiplier:3}}}},
    {name:'Halving',values:{showPhases:false,scaleType:'logarithmic'}},
    {name:'DataHealth',values:{symbol:'ETH/USDT',timeframe:'4h',days:730}},
  ]
  const check=`
    const pick=(value,shape)=>Object.fromEntries(Object.entries(shape).map(([key,expected])=>[key,expected&&typeof expected==='object'?pick(value[key],expected):value[key]]));
    const result=[];
    for(const item of input.cases){
      await visit(pages.find(page=>page.name===item.name).path);
      const state=document.querySelector(item.selector||'#main-content > :last-child').__vueParentComponent.setupState;
      await wait(()=>!state.loading&&!state.initializing);
      if(input.edit){
        for(const [key,value] of Object.entries(item.values)){
          if(value&&typeof value==='object'&&state[key]!=null)for(const [field,next] of Object.entries(value)){
            if(next&&typeof next==='object')Object.assign(state[key][field],next);else state[key][field]=next;
          }else state[key]=value;
        }
        if(item.name==='MarketScreeners'){await wait(()=>state.screeners.length);await state.select(state.screeners[0])}
      }
      await settle();
      if(item.name==='MarketScreeners')await wait(()=>state.active?.id==='s1');
      result.push({name:item.name,values:pick(state,item.values),...(item.name==='MarketScreeners'?{active:state.active.id}:{})});
      await visit('/referrals');
    }
    return {result,errors};
  `
  try {
    await page.viewport(1440,900);await page.evaluate(prepare+fixtures)
    const expected={result:cases.map(item=>({name:item.name,values:item.values,...(item.name==='MarketScreeners'?{active:'s1'}:{})})),errors:[]}
    assert.deepEqual(await page.evaluate(check,{cases,edit:true}),expected)
    assert.deepEqual(await page.evaluate(check,{cases,edit:false}),expected)
    await page.evaluate(`
      for(const key of Object.keys(localStorage).filter(key=>key.startsWith('opentrading_page_snapshot:'))){const value=JSON.parse(localStorage.getItem(key));value.savedAt=Date.now()-45*86400000;localStorage.setItem(key,JSON.stringify(value))}
      app.unmount();
    `)
    await page.navigate(session.origin+'/__tests__/blank')
    await page.evaluate(prepare+fixtures)
    assert.deepEqual(await page.evaluate(check,{cases,edit:false}),expected)
  }finally{await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

for(const width of [1440,390])test(`data columns and list values read from the left across market pages at ${width}px`,options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try{
    await page.viewport(width,900);await page.evaluate(prepare)
    await page.evaluate(`
      const {binanceMarketApi,binanceWeb3Api}=await import('/src/modules/market/api.ts');
      const row={symbol:'BTCUSDT',market:'spot',last_price:45000,mark_price:45000,price_change_pct:12,quote_volume:5000000,funding_rate_pct:.01,oi_change_24h_pct:5};
      stub(binanceMarketApi,'getBinanceMarketPairs',{items:[{...row,quote_asset:'USDT'},{...row,market:'usdm',quote_asset:'USDT'}],updated_at:Date.now()});
      stub(binanceMarketApi,'getBinanceMarketPage',{monitor:{items:[],updated_at:Date.now(),summary:{monitored_count:0,natural_count:0,momentum_count:0,focus_count:0}},spot_boards:{price_change_pct_desc:{items:[row]}},contract_boards:{price_change_pct_desc:{items:[{...row,market:'usdm'}]}},load_errors:[],refresh_status:{monitor_ready:true,boards_ready:true,snapshot_ready:true}});
      stub(binanceWeb3Api,'getBinanceWeb3HeatRankBoards',{boards:{heat_score_desc:{items:[{rank:1,symbol:'TEST',chain_id:'56',platform:'bsc',contract_address:'0x1234567890',heat_score:90,metrics:{price:1,percent_change_24h:12,market_cap:1000000,liquidity:500000}}]}}});
      stub(binanceWeb3Api,'getBinanceWeb3AddressPnlRank',{items:[{address:'0x1234567890',rank:1,chain_id:'56',win_rate:.75,pnl:500,pnl_percent:12}]});
      window.tableState=selector=>document.querySelector(selector||'#main-content > :last-child').__vueParentComponent.setupState;
    `)
    const cases=[
      {name:'BinanceMarket',setup:`s.marketFilter='spot'`},
      {name:'Web3MarketRank',setup:`s.activeView='heat'`,layouts:['table','split']},
      {name:'MacroDollarLiquidity',selector:'.liquidity-page'},
      {name:'MacroBitcoin',selector:'.signal-page',layouts:['compact']},
      {name:'EquityMarket',layouts:['matrix','directory']},
      {name:'MarketScreeners',setup:`s.active={id:'alignment',name:'Alignment',version:1,filters:{market:'spot',symbols:[],includeWeb3:false}};s.lastRun={resultCount:1,resultItems:[{market:'spot',symbol:'BTCUSDT',lastPrice:45000,priceChangePct:12,quoteVolume:5000000,fundingRatePct:.01,breakoutScore:85,oiChange1hPct:5,rsi:60,heatScore:90,web3RiskLevel:1}]}`},
    ]
    for(const item of cases){
      await page.evaluate(`await visit(pages.find(page=>page.name===input.name).path);await wait(()=>!tableState(input.selector).loading);`,item)
      if(item.setup)await page.evaluate(`const s=tableState(input.selector);${item.setup};await settle();`,item)
      for(const layout of item.layouts||['default']){
        await page.evaluate(`const s=tableState(input.selector);if(input.layout!=='default'){if(input.name==='EquityMarket')s.layout=input.layout;else s.pageLayout=input.layout}await settle();`,{...item,layout})
        const result=await auditTableAlignment(page,'#main-content')
        assert.ok(result.dataCells+result.values>0,`${item.name} ${layout}: ${JSON.stringify(result)}`)
        assert.deepEqual(result.bad,[],`${item.name} ${layout}`)
      }
    }
    assert.deepEqual(await page.evaluate('return errors'),[])
  }finally{await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close()}
})

for(const [width,height,language] of [[1440,900,'zh-CN'],[1024,600,'zh-CN'],[390,900,'zh-CN'],[390,600,'zh-CN'],[1440,900,'en']]) test(`all route headers and controls stay fixed through loading and refresh at ${width}x${height} ${language}`,options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(width,height);await page.evaluate(prepare);await installVisibilityProbe(page)
    const result={results:[],errors:[]}
    const entries=await page.evaluate('return pages')
    for(const entry of entries){
      const row=await page.evaluate(`
      (await import('/src/i18n/index.ts')).default.global.locale.value=input.language;await settle();
      const boxes=()=>{
        const main=document.querySelector('#main-content'),nodes=[main,...main.querySelectorAll('h1,header,form,input,select,button,.app-tabs,.app-hero-panel,.app-metric-strip,.observation-chart-panel')];
        return nodes.filter(node=>node.getBoundingClientRect().width>1&&getComputedStyle(node).visibility==='visible'&&!node.matches('.time-range-handle')&&!node.closest('[data-page-dialog-inactive]')).map(node=>{
          const r=node.getBoundingClientRect();return {node,label:(node.className+' '+(node.getAttribute('aria-label')||node.textContent||'')).slice(0,105),rect:[r.x,r.y,r.width,r.height]};
        });
      };
      const differences=(before,stage)=>before.flatMap(item=>{
        if(!item.node.isConnected)return stage==='refresh'?[{element:item.label,removed:true}]:[];
        const r=item.node.getBoundingClientRect();if(r.width===0)return stage==='refresh'?[{element:item.label,hidden:true}]:[];
        const delta=[r.x,r.y,r.width,r.height].map((value,index)=>index===2&&item.node.matches('h1')?0:Math.round((value-item.rect[index])*100)/100);
        return delta.some(value=>Math.abs(value)>.75)?[{element:item.label,delta}]:[];
      });
      const releaseAll=async()=>{holdAll=false;for(let n=0;n<6;n++){Object.keys(pending).forEach(release);await settle();await new Promise(r=>setTimeout(r,25));}};
      const entry=input.entry;
        // The visibility probe scrolls every ancestor to expose deep controls.
        // Reset its outer-shell scroll before measuring the next route.
        for(const node of document.querySelectorAll('html,body,#app,.app-shell')){node.scrollTop=0;node.scrollLeft=0}
        holdAll=true;await visit(entry.path);await new Promise(r=>setTimeout(r,80));await settle();
        document.querySelector('#main-content').scrollTop=0;await settle();
        const shellBoxes=()=>[...document.querySelector('.app-shell').children].map(node=>({class:node.className,y:node.getBoundingClientRect().y,height:node.getBoundingClientRect().height,scrollTop:node.scrollTop}));
        const initial=boxes();const shellBefore=shellBoxes();const toolbarBefore=[...document.querySelectorAll('.cw-header>*')].map(node=>({text:node.textContent,width:node.getBoundingClientRect().width}));await releaseAll();
        if(entry.name==='Dashboard')await wait(()=>document.querySelector('.cw-symbol')&&!document.querySelector('.cw-loading'));
        const initialShifts=differences(initial,'initial');
        const main=document.querySelector('#main-content');
        const refresh=[...main.querySelectorAll('button')].find(button=>{
          const label=button.cloneNode(true);label.querySelectorAll('[aria-hidden="true"]').forEach(node=>node.remove());
          const text=(button.getAttribute('aria-label')||label.textContent||'').trim();return /^(刷新|刷新数据|重新加载|Refresh|Reload|Reload data|Refresh data)$/i.test(text)&&button.getBoundingClientRect().width>0;
        });
        let refreshing=[],finished=[];
        if(refresh&&!refresh.disabled){const before=boxes();holdAll=true;refresh.click();await settle();refreshing=differences(before,'refresh');await releaseAll();finished=differences(before,'refresh');}
      // Transient notifications are intentional foreground surfaces: check their
      // close/retry actions, then dismiss them before inspecting the page below.
      const notifications=document.querySelector('.app-toasts');
      const notificationVisibility=notifications?await auditVisibility(notifications):{checked:0,blocked:[]};
      for(const close of document.querySelectorAll('.app-toast-close'))close.click();await settle();
      const visibility=await auditVisibility(main);
      visibility.blocked.push(...notificationVisibility.blocked);
      let layoutsChecked=1;
      for(const choice of [...main.querySelectorAll('.app-layout-switch button')].filter(node=>node.getAttribute('aria-pressed')!=='true')){
        choice.click();await settle();const alternate=await auditVisibility(main);layoutsChecked++;
        visibility.checked+=alternate.checked;visibility.blocked.push(...alternate.blocked.map(item=>({...item,layout:choice.textContent.trim()})));
      }
      const disclosures=[];
      for(const details of main.querySelectorAll('details:not(.workspace-popover):not(.cw-drawing-template)')){
        const trigger=details.querySelector(':scope>summary');if(!trigger?.checkVisibility())continue;
        const previous=details.open;details.open=false;await settle();
        const closed=getComputedStyle(trigger,'::after').backgroundSize,marker=getComputedStyle(trigger,'::marker').content;
        trigger.click();await settle();const opened=details.open,expanded=getComputedStyle(trigger,'::after').backgroundSize;
        disclosures.push({label:trigger.textContent.trim(),closed,marker,opened,expanded});details.open=previous;await settle();
      }
      const selects=[...main.querySelectorAll('select:not([multiple]):not([size]),select[size="1"]')].filter(node=>node.checkVisibility()).map(node=>({label:node.getAttribute('aria-label'),appearance:getComputedStyle(node).appearance,arrow:getComputedStyle(node).backgroundImage}));
      return {name:entry.name,initial:initialShifts,refresh:refreshing,finished,visibility,layoutsChecked,disclosures,selects,checked:initial.length,refreshed:!!refresh,errors,...initialShifts.length?{shellBefore,shellAfter:shellBoxes(),toolbarBefore,toolbarAfter:[...document.querySelectorAll('.cw-header>*')].map(node=>({text:node.textContent,width:node.getBoundingClientRect().width}))}:{}};
      `,{language,entry})
      row.alignment=await auditControlAlignment(page)
      const inspectAlignment=async()=>{
        const extra=await auditControlAlignment(page)
        row.alignment.measured+=extra.measured;row.alignment.buttonsChecked+=extra.buttonsChecked;row.alignment.issues.push(...extra.issues)
        row.alignment.fields.push(...extra.fields)
      }
      const layouts=await page.evaluate(`return document.querySelectorAll('#main-content .app-layout-switch button').length`)
      for(let index=0;index<layouts;index++){
        await page.evaluate(`document.querySelectorAll('#main-content .app-layout-switch button')[input].click();await settle()`,index)
        await inspectAlignment()
      }
      if(entry.name==='ResearchWorkbench'){
        await page.evaluate(`document.querySelector('.research-asset-list button').click();await settle()`)
        for(const tab of ['journal','alerts']){
          await page.evaluate(`const i18n=(await import('/src/i18n/index.ts')).default;[...document.querySelectorAll('.research-detail-pane button')].find(node=>node.textContent.trim()===i18n.global.t('research.tabs.'+input)).click();await settle()`,tab)
          await inspectAlignment()
        }
      }
      if(entry.name==='MarketScreeners'){
        await page.evaluate(`const i18n=(await import('/src/i18n/index.ts')).default;[...document.querySelectorAll('#main-content button')].find(node=>node.textContent.trim()===i18n.global.t('screeners.new')).click();await settle()`)
        await inspectAlignment()
      }
      result.results.push(row);result.errors=row.errors
    }
    const affected=result.results.filter(row=>row.initial.length||row.refresh.length||row.finished.length)
    const summary=affected.map(row=>({...row,initial:row.initial.slice(0,5),refresh:row.refresh.slice(0,5),finished:row.finished.slice(0,5)}))
    console.log('Route layout audit '+width+'x'+height+' '+language+':',JSON.stringify({pages:result.results.length,layouts:result.results.reduce((sum,row)=>sum+row.layoutsChecked,0),controls:result.results.reduce((sum,row)=>sum+row.visibility.checked,0),selects:result.results.reduce((sum,row)=>sum+row.alignment.measured,0),buttonLabels:result.results.reduce((sum,row)=>sum+row.alignment.buttonsChecked,0),components:[...new Set(result.results.flatMap(row=>row.alignment.fields.map(field=>field.component)))],affected:summary}))
    assert.deepEqual(result.errors,[])
    for(const row of result.results){
      for(const disclosure of row.disclosures){assert.equal(disclosure.marker,'""',JSON.stringify(disclosure));assert.equal(disclosure.opened,true);assert.notEqual(disclosure.closed,disclosure.expanded)}
      for(const select of row.selects){assert.ok(['none','base-select'].includes(select.appearance),JSON.stringify(select));assert.match(select.arrow,/svg/,JSON.stringify(select))}
    }
    assert.equal(affected.length,0,'persistent page controls and content must not shift during data loads: '+affected.map(row=>row.name).join(', '))
    const blocked=result.results.filter(row=>row.visibility.blocked.length).map(row=>({name:row.name,...row.visibility}));
    assert.equal(blocked.length,0,'every route control must remain reachable: '+JSON.stringify(blocked))
    const misaligned=result.results.filter(row=>row.alignment.issues.length).map(row=>({name:row.name,issues:row.alignment.issues}))
    assert.deepEqual(misaligned,[],'selected labels must be centered in every page: '+JSON.stringify(misaligned))
  }finally{await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

for(const [width,height] of [[1440,900],[1024,600],[390,900],[390,600]]) test(`dialog chrome and existing content stay fixed while details and lists load at ${width}x${height}`,options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(width,height);await page.evaluate(prepare);await installVisibilityProbe(page)
    const result=await page.evaluate(`
      const {createApp,createPinia,h,reactive,ref}=await import('/test/helpers/vuePage.ts');const i18n=(await import('/src/i18n/index.ts')).default;
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const spot=infos[0],perpetual={...spot,id:'binance:usdm:BTCUSDT',market:'usdm'},tokenSymbol={...spot,id:'web3:bsc:0x123',market:'web3',symbol:'TEST',name:'TEST',timeframes:['5m','15m','1h','4h','1d']};
      infos.push(perpetual,tokenSymbol);
      stub(chartApi,'symbols',infos);
      const capture=(selector,extra='')=>{const root=document.querySelector(selector);return [root,...root.querySelectorAll('header,header button,header input,header select,footer,form input,form select,form button'+(extra?','+extra:''))].filter(node=>node.getBoundingClientRect().width>1&&getComputedStyle(node).visibility==='visible').map(node=>{const r=node.getBoundingClientRect();return {node,label:(node.className+' '+(node.getAttribute('aria-label')||node.textContent||'')).slice(0,80),rect:[r.x,r.y,r.width,r.height]}})};
      const changed=before=>before.flatMap(item=>{if(!item.node.isConnected)return [];const r=item.node.getBoundingClientRect(),delta=[r.x,r.y,r.width,r.height].map((value,index)=>Math.round((value-item.rect[index])*100)/100);return delta.some(value=>Math.abs(value)>.75)?[{element:item.label,delta}]:[]});
      const mount=async(path,props)=>{const {default:View}=await import('/src/components/'+path),host=document.createElement('div');document.body.append(host);const view=createApp({render:()=>h(View,props)}).use(i18n).use(createPinia()).use(router);const vm=view.mount(host);await settle();return {view,vm,host,close(){view.unmount();host.remove()}}};
      const results=[];
      const run=async(name,path,props,selector,change,extra='')=>{const instance=await mount(path,props);await wait(()=>document.querySelector(selector));const before=capture(selector,extra);await change(instance);await settle();await new Promise(r=>setTimeout(r,60));const after=changed(before);results.push({name,changes:after,checked:before.length,visibility:await auditVisibility(document.querySelector(selector))});instance.close()};
      const symbols=reactive({modelValue:true,symbols:[],title:'switchSymbol'});
      await run('workspace symbol search','chartWorkspace/WorkspaceSymbolPicker.vue',symbols,'.symbol-picker',async()=>{symbols.symbols=Array.from({length:100},(_,i)=>({...infos[0],id:'binance:spot:BTC'+i,symbol:'BTC'+i,name:'BTC '+i}))});
      const library=reactive({modelValue:true,scripts:[],favorites:[],busy:false});
      await run('indicator library','chartWorkspace/WorkspaceIndicatorPicker.vue',library,'.indicator-library',async()=>{library.scripts=Array.from({length:100},(_,i)=>({id:'s'+i,name:'Script '+i,data:{source:'indicator("Test")'},version:1,updated_at:Date.now()}));library.busy=true});
      const calendar=reactive({open:true,value:'2026-11-30T12:00',timeZone:'Asia/Shanghai',busy:true,error:''});
      await run('replay date picker','chartWorkspace/WorkspaceReplayDatePicker.vue',calendar,'.replay-date-dialog',async()=>{calendar.busy=false});
      const indicator={indicator_id:'TGA',name:'财政部账户',unit:'M USD',group_label:'政策与准备金池',description:'财政部账户每日余额。',is_scored:false,current_value:100,last_updated:'2026-11-30',data_lag_days:0,history:[]};
      let resolveHistory;
      await run('liquidity details','market/LiquidityIndicatorDialog.vue',{indicator,initialDays:365,loadHistory:()=>new Promise(resolve=>resolveHistory=resolve)},'.liquidity-detail-dialog',async()=>{resolveHistory({...indicator,history:Array.from({length:100},(_,i)=>({date:'2026-10-'+String(i%28+1).padStart(2,'0'),value:100+i}))})},'.liquidity-detail-metrics,.liquidity-detail-periods,.liquidity-detail-chart');
      const format=value=>value==null?'—':Number(value).toFixed(2);
      const web3=reactive({open:true,token:{chain_id:'56',platform:'bsc',contract_address:'0x123',symbol:'TEST',heat_score:60,rank:1,metrics:{}},interval:'1h',intervals:['5m','15m','1h','4h','1d'],detailLoading:true,detailError:'',dynamic:null,audit:null,formatScore:format,formatPrice:format,formatSigned:format,formatCompact:format,valueTone:()=>''});
      await run('Web3 token details','market/BinanceWeb3TokenDialog.vue',web3,'[aria-labelledby="web3-token-dialog-title"]',async()=>{web3.detailLoading=false;web3.dynamic={price:12,price_change_24h:4,volume_24h:20000,holders:1000,count_24h:200};web3.audit={risk_items:[]}},'.web3-chart-plot,aside>div.grid');
      const contract=reactive({open:true,market:'usdm',marketLabel:'合约',title:'BTC/USDT',symbol:'BTCUSDT',contractDetailLoading:true,contractDetail:null,contractDetailError:''});
      await run('contract details','market/BinanceSymbolChartDialog.vue',contract,'[aria-labelledby="binance-chart-dialog-title"]',async()=>{const detail={};for(const key of ['open_interest','taker_volume','basis','force_orders','long_short_ratio','top_trader_accounts','top_trader_positions'])detail[key]={items:[]};contract.contractDetail=detail;contract.contractDetailLoading=false},'.binance-chart-plot');
      held.getWorkbench=true;
      const add=await mount('research/AddToResearchButton.vue',{symbol:'BTC/USDT',displayName:'BTC',assetClass:'crypto'});add.host.querySelector('button').click();await wait(()=>document.querySelector('.research-add-dialog'));const before=capture('.research-add-dialog');release('getWorkbench');await settle();results.push({name:'add to research',changes:changed(before),checked:before.length,visibility:await auditVisibility(document.querySelector('.research-add-dialog'))});add.close();
      return {results,errors};
    `)
    console.log('Dialog layout audit '+width+':',JSON.stringify(result))
    assert.deepEqual(result.errors,[])
    assert.equal(result.results.filter(row=>row.visibility.blocked.length).length,0,'dialog controls must remain reachable: '+JSON.stringify(result.results.filter(row=>row.visibility.blocked.length)))
    assert.equal(result.results.filter(row=>row.changes.length).length,0,'dialog layout must remain stable while data loads')
  }finally{await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

for(const width of [1440,390]) test(`calculations, review refresh and workspace controls retain their layout at ${width}px`,options,async()=>{
  session??=await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try{
    await page.viewport(width,900);await page.evaluate(prepare);await installVisibilityProbe(page)
    const result=await page.evaluate(`
      const {createApp,createPinia,ref,reactive}=await import('/test/helpers/vuePage.ts');const i18n=(await import('/src/i18n/index.ts')).default;
      const {toolsApi}=await import('/src/modules/tools/api.ts'),{researchApi}=await import('/src/modules/research/api.ts');
      const capture=selector=>[...document.querySelectorAll(selector)].filter(node=>node.getBoundingClientRect().width>1).map(node=>{const r=node.getBoundingClientRect();return {node,label:node.className,rect:[r.x,r.y,r.width,r.height]}});
      const changed=before=>before.flatMap(item=>{if(!item.node.isConnected)return [{element:item.label,removed:true}];const r=item.node.getBoundingClientRect(),delta=[r.x,r.y,r.width,r.height].map((value,index)=>Math.round((value-item.rect[index])*100)/100);return delta.some(value=>Math.abs(value)>.75)?[{element:item.label,delta}]:[]});
      const results=[];
      const rerun=async(name,key,action,selector)=>{const before=capture(selector);held[key]=true;action();await wait(()=>pending[key]?.length);await settle();const loading=changed(before);release(key);await settle();await new Promise(r=>setTimeout(r,100));await settle();results.push({name,loading,finished:changed(before),visibility:await auditVisibility(document.querySelector('#main-content'))})};
      const prices=Array.from({length:24},(_,i)=>({time:1704067200+i*3600,open:100+i,high:103+i,low:98+i,close:101+i}));
      stub(toolsApi,'comparePairs',{data_a:prices,data_b:prices,ratio_ohlc:prices,statistics:{aligned_points:24,symbol_a_return_pct:1,symbol_b_return_pct:2,excess_return_pct:-1,return_correlation:.9}});
      await visit('/tools/compare?symbol_a=BTC&symbol_b=ETH&days=1&timeframe=1h');await wait(()=>!document.querySelector('.compare-submit').disabled);document.querySelector('.compare-submit').click();await wait(()=>document.querySelectorAll('[data-chart] canvas').length>=3);await settle();await new Promise(r=>setTimeout(r,150));
      await rerun('comparison','comparePairs',()=>document.querySelector('.compare-submit').click(),'.compare-config,.compare-metrics,[data-chart],.compare-submit');
      const history=Array.from({length:30},(_,i)=>({date:new Date(Date.UTC(2024,0,i+1)).toISOString().slice(0,10),price:100+i,avg_cost:100+i*.5,roi:i*.2,invested:(i+1)*100,value:(i+1)*105,coins:i+1}));
      stub(toolsApi,'runSimulation',{history,current_price:150,pricing_currency:'USDT',pricing_symbol:'BTC/USDT',roi:5,final_value:3150,total_invested:3000,average_cost:114.5,total_coins:30,total_days:30});
      await visit('/tools/dca');await wait(()=>!document.querySelector('.dca-submit').disabled);document.querySelector('.dca-configuration form').requestSubmit();await wait(()=>document.querySelectorAll('.dca-results canvas').length===3);await settle();await new Promise(r=>setTimeout(r,150));
      await rerun('DCA','runSimulation',()=>document.querySelector('.dca-configuration form').requestSubmit(),'.dca-market-context,.dca-workspace,.dca-results,.dca-roi-panel,.dca-results canvas,.dca-submit');
      stub(researchApi,'listSignals',{items:Array.from({length:4},(_,i)=>({id:'signal-'+i,symbol:'BTC/USDT',timeframe:'1h',source:'rules',outcomeStatus:'pending',reason:'测试信号',entry:60000,target:61000,stop:59000,confidence:75,version:1})),total:140});
      await visit(pages.find(page=>page.name==='TradeSignalReview').path);await wait(()=>document.querySelectorAll('#main-content article.p-5:not(.app-panel)').length===4);await settle();
      const review=document.querySelector('#main-content').lastElementChild.__vueParentComponent.setupState;
      await rerun('signal review','listSignals',()=>void review.load(),'#main-content header,#main-content form,#main-content article.p-5,#main-content nav[aria-label]');
      await visit('/referrals');
      const {h}=await import('/test/helpers/vuePage.ts'),{default:Tabs}=await import('/src/components/AppTabs.vue'),{default:Filters}=await import('/src/components/market/EquityCatalogFilters.vue');await import('/src/views/indicators/equityMarket.css');
      const catalog=reactive({count:undefined}),catalogHost=document.createElement('div');catalogHost.className='equities-page';document.body.append(catalogHost);
      const catalogApp=createApp({render:()=>h('div',[h(Tabs,{id:'audit',label:'Markets',modelValue:'a',tabs:[{id:'a',label:'A',count:catalog.count},{id:'b',label:'B',count:catalog.count}]}),h(Filters,{id:'audit',variant:'bar',platform:'all',assetType:'all',tradingType:'all',sharedOnly:false,spotCount:catalog.count??null,perpetualCount:catalog.count??null})])}).use(i18n);catalogApp.mount(catalogHost);await settle();
      const catalogBoxes=capture('#audit-tab-a,#audit-tab-b,.eq-filter-trading label');catalog.count=24680;await settle();
      // Counts use their actual text width; keep the tab row's vertical geometry
      // stable without reserving six empty digits beside a one-digit count.
      const countChanges=changed(catalogBoxes).filter(row=>Math.abs(row.delta[1])>.75||Math.abs(row.delta[3])>.75);
      results.push({name:'catalog counts',loading:[],finished:countChanges});catalogApp.unmount();catalogHost.remove();
      const mount=async(path,props,style='height:500px')=>{const {default:View}=await import('/src/components/chartWorkspace/'+path),host=document.createElement('div');host.style.cssText=style;document.body.append(host);const view=createApp(View,props).use(i18n).use(createPinia()).use(router),vm=view.mount(host);await settle();return {view,vm,host,close(){view.unmount();host.remove()}}};
      const tester=await mount('StrategyTester.vue',{symbol:infos[0],timeframe:'1h',dark:true});const state=tester.vm.$.setupState;
      const controlBoxes=capture('.tester-controls,.tester-controls input,.tester-controls button,.tester-controls select,.tester-properties');
      const request={symbol:infos[0].id,timeframe:'1h',start:Date.now()-86400000,end:Date.now()};state.selected={id:'run-1',status:'running',request,progress:{phase:'computing',mode:'measured',total:100,completed:50}};await settle();const running=changed(controlBoxes);
      state.selected={id:'run-1',status:'completed',request,summary:{}};await settle();results.push({name:'strategy controls',loading:running,finished:changed(controlBoxes)});tester.close();
      const r={open:ref(true),active:ref(true),picking:ref(false),loading:ref(true),playing:ref(false),ended:ref(false),processing:ref(false),speed:ref(1),now:ref(Date.now()),sourceStep:ref('1m'),stepInterval:ref('source'),stepOptions:ref(['1m','1h']),synchronized:ref(false),amount:ref(1000),symbol:ref(infos[0]),hasOrder:ref(false),error:ref(''),costError:ref(''),costs:ref({maker:0,taker:0,funding:false}),margin:ref({mode:'cash',leverage:1,maintenance:.005}),setCosts:()=>true,capital:ref({initial:100000,available:100000}),account:reactive({realized:0,unrealized:0,trades:[],pendingOrders:[],funding:[],fees:0})};
      const host=document.createElement('div');host.style.cssText='position:fixed;inset:0;pointer-events:none';document.body.append(host);
      const replay=await mount('WorkspaceReplayControls.vue',{controller:r,paper:r,orders:{},host,geometry:{left:0,right:innerWidth,top:0,bottom:900},timeZone:'Asia/Shanghai',dateOpen:false,orderError:'',visible:true});await new Promise(r=>setTimeout(r,100));
      const replayBoxes=capture('.cw-replay-floating,.cw-replay-bar button,.cw-replay-bar select,.cw-replay-trading-row');r.loading.value=false;await settle();const playing=changed(replayBoxes);r.ended.value=true;await settle();results.push({name:'replay controls',loading:playing,finished:changed(replayBoxes)});replay.close();host.remove();
      return {results,errors};
    `)
    console.log('Action layout audit '+width+':',JSON.stringify(result))
    assert.deepEqual(result.errors,[])
    assert.equal(result.results.filter(row=>row.visibility?.blocked.length).length,0,'result controls must remain reachable: '+JSON.stringify(result.results.filter(row=>row.visibility?.blocked.length)))
    assert.equal(result.results.filter(row=>row.loading.length||row.finished.length).length,0,'running and completed results must retain the existing controls and charts')
  }finally{await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

for(const [width,height] of [[1764,932],[1280,800],[390,900]]) test(`every real page retains its instance and scroll position at ${width}px`, options, async () => {
  session ??= await browserSession({publicSite:false})
  installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(width,height)
    await page.evaluate(prepare)
    const results=await page.evaluate(`
      window.observed=new Map();const result=[];
      for(const page of pages){
        await visit(page.path);
        if(page.name==='Dashboard')await wait(()=>document.querySelector('.cw-symbol')&&!document.querySelector('.cw-loading'));
        await settle();
        const main=document.querySelector('#main-content'),node=main.lastElementChild;
        main.scrollTop=Math.min(130,Math.max(0,main.scrollHeight-main.clientHeight));await settle();
        const nested=[...main.querySelectorAll('*')].filter(node=>node instanceof HTMLElement&&node.clientHeight>60&&node.scrollHeight>node.clientHeight+30&&/auto|scroll/.test(getComputedStyle(node).overflowY));
        nested.forEach(node=>node.scrollTop=Math.min(90,node.scrollHeight-node.clientHeight));await settle();
        observed.set(page.name,{node,top:main.scrollTop,nested:nested.map(node=>({node,top:node.scrollTop}))});
        result.push({name:page.name,heading:main.querySelector('h1')?.textContent||main.querySelector('.cw-symbol')?.textContent,
          blank:!main.textContent.trim(),overflow:main.scrollWidth>main.clientWidth+1||document.documentElement.scrollWidth>innerWidth,
          alerts:[...main.querySelectorAll('[role=alert]')].map(node=>node.textContent.trim())});
      }
      return {pages:result,errors,calls};
    `)
    assert.deepEqual(results.errors,[])
    for(const result of results.pages){assert.equal(result.blank,false,JSON.stringify(result));assert.equal(result.overflow,false,JSON.stringify(result));assert.ok(result.heading,JSON.stringify(result));assert.deepEqual(result.alerts,[],JSON.stringify(result))}
    const revisited=await page.evaluate(`
      const result=[];
      for(const page of [...pages].reverse()){
        await visit(page.path);const main=document.querySelector('#main-content'),saved=observed.get(page.name);
        result.push({name:page.name,same:main.lastElementChild===saved.node,top:main.scrollTop,expected:saved.top,
          nested:saved.nested.map(item=>({same:item.node.isConnected,top:item.node.scrollTop,expected:item.top}))});
      }
      return {pages:result,errors,calls};
    `)
    assert.deepEqual(revisited.errors,[])
    for(const result of revisited.pages){assert.equal(result.same,true,JSON.stringify(result));assert.ok(Math.abs(result.top-result.expected)<=1,JSON.stringify(result));
      for(const nested of result.nested){assert.equal(nested.same,true,JSON.stringify(result));assert.ok(Math.abs(nested.top-nested.expected)<=1,JSON.stringify(result))}}
    assert.equal(revisited.calls.comparePairs||0,0)
    assert.equal(revisited.calls.runSimulation||0,0)
    for(const key of ['run','runScreener','evaluateSignals','repairData'])assert.equal(revisited.calls[key]||0,0,key)
    const redirects=await page.evaluate(`
      const result=[];
      for(const path of ['/indicators/market-signals','/indicators/market-data','/indicators/macro-signals']){
        await visit(path);result.push({name:router.currentRoute.value.name,blank:!document.querySelector('#main-content').textContent.trim()});
      }
      return result;
    `)
    assert.deepEqual(redirects,[{name:'MacroBitcoin',blank:false},{name:'MacroDollarLiquidity',blank:false},{name:'MacroDollarLiquidity',blank:false}])
    const rapid=await page.evaluate(`
      await Promise.all([router.push('/settings'),router.push('/research'),router.push('/tools/dca')]);await settle();
      return {name:router.currentRoute.value.name,visible:!!document.querySelector('.dca-page'),
        top:document.querySelector('#main-content').scrollTop,expected:observed.get('DCA').top,errors};
    `)
    assert.equal(rapid.name,'DCA');assert.equal(rapid.visible,true);assert.ok(Math.abs(rapid.top-rapid.expected)<=1,JSON.stringify(rapid));assert.deepEqual(rapid.errors,[])
  } finally {await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

test('cached pages keep visible content and edited selections while refreshing or returning', options, async () => {
  session ??= await browserSession({publicSite:false})
  installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(1764,932)
    await page.evaluate(prepare)
    const signals=await page.evaluate(`
      await visit('/indicators/macro-signals/bitcoin');await wait(()=>document.querySelector('.signal-group'));
      const group=document.querySelector('.signal-group'),top=group.getBoundingClientRect().top;
      held.getIndicators=true;document.querySelector('.signal-refresh').click();await settle();
      const result={retained:group.isConnected,top:document.querySelector('.signal-group')?.getBoundingClientRect().top??null,
        expected:top,skeletons:document.querySelectorAll('.signal-card-grid > .animate-pulse').length};release('getIndicators');await settle();return result;
    `)
    assert.equal(signals.retained,true,JSON.stringify(signals))
    assert.equal(signals.skeletons,0)
    assert.equal(signals.top,signals.expected)

    const chart=await page.evaluate(`
      window.chartPath='/?symbol=binance:spot:BTCUSDT&timeframe=1h';await visit(chartPath);
      await wait(()=>document.querySelector('.cw-symbol')&&!document.querySelector('.cw-loading'));
      const state=document.querySelector('#main-content').lastElementChild.__vueParentComponent.setupState;
      await state.selectSymbol('binance:spot:ETHUSDT');await settle();const before=document.querySelector('.cw-symbol').textContent;
      await visit('/referrals');await visit(chartPath);await settle();
      const after=document.querySelector('.cw-symbol').textContent;
      const {chartWorkspaceLink}=await import('/src/modules/chartWorkspace/workspaceRoute.ts');
      const openBtc=chartWorkspaceLink('binance:spot:BTCUSDT','1h');
      await visit('/referrals');await visit(openBtc);
      await wait(()=>state.activeSymbolId===openBtc.query.symbol);
      await state.selectSymbol('binance:spot:ETHUSDT');await state.setPeriod('15');
      await visit('/referrals');await visit(openBtc);
      await wait(()=>state.activeSymbolId===openBtc.query.symbol&&state.backendPeriod==='1h');
      return {before,after,reopened:state.activeSymbolId};
    `)
    assert.match(chart.before,/ETH/)
    assert.equal(chart.after,chart.before,JSON.stringify(chart))
    assert.equal(chart.reopened,'binance:spot:BTCUSDT')

    const compare=await page.evaluate(`
      const path='/tools/compare?symbol_a=BTC&symbol_b=ETH&timeframe=1h&days=1';await visit(path);
      await wait(()=>!document.querySelector('.compare-submit').disabled);
      const state=document.querySelector('.compare-page').__vueParentComponent.setupState;state.config.symbolB='SOL';await settle();
      await visit('/referrals');await visit(path);
      return {symbol:state.config.symbolB,calls:calls.comparePairs||0};
    `)
    assert.deepEqual(compare,{symbol:'SOL',calls:0})

    const halving=await page.evaluate(`
      await visit('/tools/halving');await settle();const before=calls.getCurrentPrice;
      await visit('/referrals');await visit('/tools/halving');await settle();return {before,after:calls.getCurrentPrice,errors};
    `)
    assert.equal(halving.after,halving.before,JSON.stringify(halving))
    assert.deepEqual(halving.errors,[])
  } finally {await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

test('workspace retains EMA 60 through page navigation, autosave and a fresh app mount', options, async () => {
  session ??= await browserSession({publicSite:false})
  installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(1440,900)
    await page.evaluate(prepare)
    const edited=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const originalBars=chartApi.bars,documents=chartApi.documents,save=chartApi.save;
      window.savedLayouts=new Map();
      chartApi.bars=async query=>{const response=await originalBars(query),step=3600000,end=Math.floor(Date.now()/step)*step;
        return {...response,bars:Array.from({length:300},(_,i)=>({time:end-(300-i)*step,closeTime:end-(299-i)*step,open:100+i*.2,high:105+i*.2,low:95+i*.2,close:102+i*.2,volume:10,closed:true}))}};
      chartApi.documents=async kind=>kind==='layouts'?[...savedLayouts.values()]:documents(kind);
      chartApi.save=async(kind,id,body)=>{const value=await save(kind,id,body);if(kind==='layouts')savedLayouts.set(id,structuredClone(value));return value};
      await visit('/');await wait(()=>document.querySelector('.cw-symbol')&&!document.querySelector('.cw-loading'));
      window.chartState=()=>document.querySelector('.chart-workspace').__vueParentComponent.setupState;
      const state=chartState();await state.chart.setLayout('2h');await settle();
      const workspace=state.workspace;await Promise.all(workspace.cells().map(c=>c.chart.ready()));
      workspace.cells()[0].chart.addNativeIndicator('ema').setInputs({length:10});
      workspace.setActiveCell(workspace.cells()[1].id);workspace.context().addNativeIndicator('ema');await settle();
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      window.openEma=async()=>{const cell=chartState().workspace.active,handle=cell.chart.indicators().find(h=>h.nativeType==='ema');
        const end=performance.now()+5000;while(true){WorkspaceRenderer.forHost(cell.host).openIndicatorSettings(handle.id);await settle();if(document.querySelector('.cw-ma-settings'))return;if(performance.now()>end)throw Error('EMA settings did not open');await new Promise(resolve=>setTimeout(resolve,20))}};
      await openEma();document.querySelector('.cw-ma-add').click();await settle();document.querySelectorAll('.vela-ind-dialog .vela-dialog-footer button')[2].click();await settle();
      window.emaInputs=structuredClone(workspace.active.chart.indicators().find(h=>h.nativeType==='ema').inputValues());
      await state.layoutsController.saveNow();
      return {lengths:[emaInputs.length,...JSON.parse(emaInputs.additionalLines).map(line=>line.length)],saved:savedLayouts.size,errors};
    `)
    assert.deepEqual(edited.lengths,[10,60]);assert.equal(edited.saved,1);assert.deepEqual(edited.errors,[])
    const returned=await page.evaluate(`
      const original=chartState().workspace;
      await visit('/referrals');await visit('/');await settle();await openEma();
      const lengths=[...document.querySelectorAll('.cw-ma-row:not(.cw-ma-head) input[data-field=length]')].map(input=>Number(input.value));
      document.querySelectorAll('.vela-ind-dialog .vela-dialog-footer button')[1].click();await settle();
      await chartState().layoutsController.saveNow();
      return {same:chartState().workspace===original,lengths,retained:JSON.stringify(chartState().workspace.active.chart.indicators().find(h=>h.nativeType==='ema').inputValues())===JSON.stringify(emaInputs),errors};
    `)
    assert.equal(returned.same,true);assert.deepEqual(returned.lengths,[10,60]);assert.equal(returned.retained,true);assert.deepEqual(returned.errors,[])
    const reloaded=await page.evaluate(`
      app.unmount();
      const {createApp,createPinia}=await import('/test/helpers/vuePage.ts'),i18n=(await import('/src/i18n/index.ts')).default;
      window.app=createApp((await import('/src/App.vue')).default).use(i18n).use(createPinia()).use(router);
      app.config.errorHandler=error=>errors.push(String(error));app.mount('#app');
      await wait(()=>document.querySelector('.cw-symbol')&&!document.querySelector('.cw-loading'));
      await openEma();const lengths=[...document.querySelectorAll('.cw-ma-row:not(.cw-ma-head) input[data-field=length]')].map(input=>Number(input.value));
      document.querySelectorAll('.vela-ind-dialog .vela-dialog-footer button')[1].click();await settle();
      const cell=chartState().workspace.active,h=cell.chart.indicators().find(h=>h.nativeType==='ema');
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      return {lengths,retained:JSON.stringify(h.inputValues())===JSON.stringify(emaInputs),painted:WorkspaceRenderer.forHost(cell.host).readFeature('opentrading.indicatorPicking').geometry(h.id).length,errors};
    `)
    assert.deepEqual(reloaded.lengths,[10,60]);assert.equal(reloaded.retained,true);assert.equal(reloaded.painted,2);assert.deepEqual(reloaded.errors,[])
  } finally {await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

test('paper orders fill at the fresh chart price across candle periods and retain their protection', options, async () => {
  session ??= await browserSession({publicSite:false})
  installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    const pending=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      for(const info of infos)info.timeframes.push('1m','5m');
      chartApi.quotes=async ids=>ids.map(id=>({id,price:60750,updated_at:Date.now()-1000}));
      chartApi.bars=async q=>{const size=({'1m':60000,'5m':300000,'1h':3600000}[q.timeframe]??86400000),end=Math.floor(Date.now()/size)*size;
        return {symbol:infos.find(i=>i.id===q.symbol),timeframe:q.timeframe,source:'test',bars:Array.from({length:200},(_,i)=>({time:end-(199-i)*size,closeTime:end-(198-i)*size,open:60750,high:60800,low:60700,close:60750,volume:10,closed:i<199}))}};
      await visit('/');await wait(()=>document.querySelector('.cw-symbol')&&!document.querySelector('.cw-loading'));
      window.state=document.querySelector('.chart-workspace').__vueParentComponent.setupState;
      await state.chart.setPeriod('5');await wait(()=>state.workspace.active.chart.market.timeframe==='5');
      await wait(()=>sockets.some(socket=>socket.subscriptions.has('binance:spot:BTCUSDT:5m')));
      const placed=await state.chart.paper.place(-1,'limit',60756.7);
      state.chart.paper.account.addExit(61007.72,Date.now());state.chart.paper.account.addExit(60274.65,Date.now());await settle();
      return {placed,pending:!!state.chart.paper.account.pending,label:document.querySelector('.cw-replay-order .cw-replay-pnl')?.textContent,errors};
    `)
    assert.equal(pending.placed,true);assert.equal(pending.pending,true);assert.match(pending.label,/待成交/);assert.deepEqual(pending.errors,[])
    const filled=await page.evaluate(`
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const cell=state.workspace.active,renderer=WorkspaceRenderer.forHost(cell.host),last=renderer.priceBars.at(-1);
      const socket=sockets.find(socket=>socket.subscriptions.has('binance:spot:BTCUSDT:5m')),subscription=socket.subscriptions.get('binance:spot:BTCUSDT:5m');
      socket.onmessage({data:JSON.stringify({...subscription,type:'bar',sequence:1,live:true,observed_at:Date.now(),bar:{...last,close:60772.66}})});
      await wait(()=>!!state.chart.paper.account.position);await settle();await state.chart.journal.flush();
      const record=state.chart.journal.records.value.find(record=>record.state==='open');
      return {chart:renderer.latestPrice,entry:state.chart.paper.account.position.price,pending:!!state.chart.paper.account.pending,
        exits:state.chart.paper.account.position.exits.length,label:document.querySelector('.cw-replay-order .cw-replay-pnl')?.textContent,
        savedEntry:record?.position.price,requested:record?.placed.price,errors};
    `)
    assert.equal(filled.chart,60772.66);assert.equal(filled.entry,60772.66);assert.equal(filled.pending,false)
    assert.equal(filled.exits,2);assert.doesNotMatch(filled.label,/待成交/)
    assert.equal(filled.savedEntry,60772.66);assert.equal(filled.requested,60756.7);assert.deepEqual(filled.errors,[])
    const protection=await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts'),{WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const renderer=WorkspaceRenderer.forHost(state.workspace.active.host),socket=sockets.find(socket=>socket.subscriptions.has('binance:spot:BTCUSDT:5m'));
      const subscription=socket.subscriptions.get('binance:spot:BTCUSDT:5m');let sequence=1;
      const tick=price=>{const last=renderer.priceBars.at(-1);socket.onmessage({data:JSON.stringify({...subscription,type:'bar',sequence:++sequence,live:true,observed_at:Date.now()+sequence,bar:{...last,high:Math.max(last.high,price),low:Math.min(last.low,price),close:price}})})};
      tick(61007.72);await wait(()=>!state.chart.paper.account.position);await settle();
      const initialReason=state.chart.paper.account.trades.at(-1).reason,checks=[];
      chartApi.quotes=async()=>{throw Error('the separate quote query is unavailable')};
      for(const side of [1,-1])for(const kind of ['tp','sl']){
        document.querySelector(side===1?'.cw-replay-buy':'.cw-replay-sell').click();
        await wait(()=>!!state.chart.paper.account.position&&!state.chart.paper.loading.value);
        const position=state.chart.paper.account.position,price=position.price+side*(kind==='tp'?100:-100);
        state.chart.paper.account.addExit(price,Date.now());await settle();
        tick(price);await wait(()=>!state.chart.paper.account.position);await settle();
        const fill=state.chart.paper.account.trades.at(-1);
        checks.push({side,kind,actual:fill.reason,exit:fill.exit,expected:price,labels:document.querySelectorAll('.cw-replay-order').length});
      }
      await state.chart.journal.flush();return {initialReason,checks,closed:state.chart.journal.records.value.filter(row=>row.state==='closed').length,errors};
    `)
    assert.equal(protection.initialReason,'sl');assert.equal(protection.closed,5);assert.deepEqual(protection.errors,[])
    for(const check of protection.checks){assert.equal(check.actual,check.kind);assert.equal(check.exit,check.expected);assert.equal(check.labels,0)}
  } finally {await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

test('liquidity reload does not move its existing charts',options,async()=>{
  session ??= await browserSession({publicSite:false})
  installResponses()
  let resolve
  session.respond('/api/v1/signal-lab/liquidity',()=>resolve?new Promise(done=>{resolve=()=>done(liquidity)}):liquidity)
  const page=await session.page(await session.context())
  try {
    await page.viewport(1764,932);await page.evaluate(prepare)
    const before=await page.evaluate(`await visit('/indicators/macro-signals/dollar-liquidity');await wait(()=>document.querySelector('.content-grid'));return document.querySelector('.content-grid').getBoundingClientRect().top`)
    resolve=()=>{}
    const during=await page.evaluate(`document.querySelector('.header-actions .liquidity-button').click();await settle();return document.querySelector('.content-grid').getBoundingClientRect().top`)
    assert.equal(during,before)
  } finally {resolve?.();await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

test('cached page dialogs cannot cover the next page or keep it inert',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(1764,932);await page.evaluate(prepare)
    const result=await page.evaluate(`
      await visit('/tools/compare');await wait(()=>!document.querySelector('.compare-submit').disabled);
      document.querySelector('.compare-symbol-field .symbol-trigger').click();await wait(()=>document.querySelector('[role=dialog]'));await settle();
      const opened=[...document.querySelectorAll('[role=dialog]')].some(node=>node.getBoundingClientRect().width>0);
      await visit('/referrals');await settle();
      const result={opened,visible:[...document.querySelectorAll('[role=dialog]')].filter(node=>node.getBoundingClientRect().width>0).length,
        blocked:!!document.querySelector('#main-content').closest('[inert]'),overflow:document.body.style.overflow,errors};
      await visit('/tools/compare');await settle();
      return {...result,restored:[...document.querySelectorAll('[role=dialog]')].some(node=>node.getBoundingClientRect().width>0)};
    `)
    assert.deepEqual(result,{opened:true,visible:0,blocked:false,overflow:'',errors:[],restored:true})
  } finally {await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

test('drafts, filters and a changed research timeframe survive page navigation',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(1764,932);await page.evaluate(prepare)
    const result=await page.evaluate(`
      const state=()=>document.querySelector('#main-content').lastElementChild.__vueParentComponent.setupState;
      await visit('/research');await wait(()=>state().activeItem?.id==='i1');state().editItem.thesis='还没保存的研究观点';await settle();
      await visit('/referrals');await visit('/research');await settle();const thesis=state().editItem.thesis;
      await visit('/research/screeners');state().newScreener();state().form.name='还没保存的筛选器';await settle();
      await visit('/referrals');await visit('/research/screeners');const screener=state().form.name;
      await visit('/research/signals');state().filters.symbol='ETH';await settle();
      await visit('/referrals');await visit('/research/signals');const filter=state().filters.symbol;
      await visit('/settings');await wait(()=>!state().llmLoading);state().apiKeyDraft='test-local-draft';await settle();
      await visit('/referrals');await visit('/settings');const settings=state().apiKeyDraft;
      localStorage.setItem('opentrading:preferences:equity-market',JSON.stringify({assetType:'index',platform:'okx'}));
      await visit('/indicators/equities');await wait(()=>document.querySelector('#eq-search-input'));
      const equity=[document.querySelector('.eq-filter-kind select').value,document.querySelector('.eq-filter-platform select').selectedOptions[0].textContent];
      const searchInput=document.querySelector('#eq-search-input');searchInput.value='Apple';searchInput.dispatchEvent(new Event('input',{bubbles:true}));await settle();
      await visit('/referrals');await visit('/indicators/equities');const search=document.querySelector('#eq-search-input').value;
      await visit('/research/assets/BTC~USDT');await settle();state().timeframe='4h';await settle();
      const timeframe=requests.getAsset.at(-1)[1],assetCalls=calls.getAsset;
      await visit('/referrals');await visit('/research/assets/BTC~USDT');await settle();
      const sameTimeframe=state().timeframe==='4h'&&calls.getAsset===assetCalls;
      return {thesis,screener,filter,settings,equity,search,timeframe,sameTimeframe,errors};
    `)
    assert.deepEqual(result,{thesis:'还没保存的研究观点',screener:'还没保存的筛选器',filter:'ETH',settings:'test-local-draft',search:'Apple',
      equity:['index','OKX'],timeframe:'4h',sameTimeframe:true,errors:[]})
  } finally {await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

test('late comparison defaults cannot replace inputs edited during page startup',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(1764,932);await page.evaluate(prepare)
    const result=await page.evaluate(`
      held.getContract=true;
      localStorage.setItem('opentrading_page_snapshot:tools:compare',JSON.stringify({version:2,savedAt:Date.now(),data:{config:{symbolA:'BTC',symbolB:'ETH',days:1,timeframe:'1h'}}}));
      await visit('/tools/compare?symbol_a=BTC&symbol_b=ETH');
      const state=document.querySelector('.compare-page').__vueParentComponent.setupState,initial={...state.config};
      Object.assign(state.config,{symbolA:'ETH',symbolB:'BTC',days:3,timeframe:'1d'});await settle();
      release('getContract');await wait(()=>state.ready);await settle();
      return {initial,config:{...state.config},calls:calls.comparePairs||0,errors};
    `)
    assert.deepEqual(result,{initial:{symbolA:'BTC',symbolB:'ETH',days:1,timeframe:'1h'},config:{symbolA:'ETH',symbolB:'BTC',days:3,timeframe:'1d'},calls:0,errors:[]})
  } finally {await page.evaluate('Object.keys(held||{}).forEach(release);app?.unmount()').catch(()=>{});await page.close()}
})

test('market pages pause their timers and finish useful pending reads across navigation',options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  try {
    await page.viewport(1764,932);await page.evaluate(prepare)
    const result=await page.evaluate(`
      const originalSet=window.setInterval.bind(window),originalClear=window.clearInterval.bind(window),timers=new Map();
      window.setInterval=(fn,delay,...args)=>{const id=originalSet(fn,delay,...args);timers.set(id,delay);return id};
      window.clearInterval=id=>{timers.delete(id);originalClear(id)};
      const {binanceMarketApi}=await import('/src/modules/market/api.ts');
      const timeouts=new Map(),schedule=window.setTimeout.bind(window),cancel=window.clearTimeout.bind(window);
      window.setTimeout=(fn,delay,...args)=>{const id=schedule(fn,delay,...args);if(fn.toString().includes('startAutoRefresh'))timeouts.set(id,delay);return id};
      window.clearTimeout=id=>{timeouts.delete(id);cancel(id)};
      held.getBinanceMarketPairs=true;await visit('/indicators/binance-market');await settle();
      const initial=calls.getBinanceMarketPairs,scheduled=timeouts.size;
      await visit('/referrals');release('getBinanceMarketPairs');await settle();
      const marketPaused=scheduled===1&&!timeouts.size;
      await visit('/indicators/binance-market');await settle();const marketResumed=calls.getBinanceMarketPairs;
      const emptyBoard=document.querySelector('.binance-market-page .app-responsive-table');
      held.getBinanceMarketPairs=true;
      const marketState=document.querySelector('#main-content').lastElementChild.__vueParentComponent.setupState;
      void marketState.fetchData();await settle();
      const keptEmpty=emptyBoard?.isConnected&&document.querySelectorAll('.binance-market-page .app-skeleton-row').length===0;
      await visit('/referrals');release('getBinanceMarketPairs');await settle();
      await visit('/tools/halving');await settle();const halvingActive=[...timers.values()].filter(delay=>[15000,60000,1800000].includes(delay)).length;
      await visit('/referrals');await settle();const halvingPaused=[...timers.values()].every(delay=>![15000,60000,1800000].includes(delay));
      return {initial,marketPaused,marketResumed,keptEmpty,halvingActive,halvingPaused,errors};
    `)
    assert.deepEqual(result,{initial:1,marketPaused:true,marketResumed:1,keptEmpty:true,halvingActive:3,halvingPaused:true,errors:[]})
  } finally {await page.evaluate('Object.keys(held||{}).forEach(release);app?.unmount()').catch(()=>{});await page.close()}
})

for(const [width,height] of [[1764,932],[390,900]]) test(`slow page reads keep headers and controls in place at ${width}px`,options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  const cases=[
    {path:'/',keys:['bars'],anchor:'.cw-symbol',live:true},
    {path:'/indicators/asset-observation',keys:['symbols'],anchor:'.observation-header'},
    {path:'/indicators/macro-signals/bitcoin',keys:['getIndicators'],anchor:'.signal-toolbar'},
    {path:'/indicators/binance-market',keys:['getBinanceMarketPairs'],anchor:'.app-workspace-header'},
    {path:'/indicators/web3-rank',keys:['getBinanceWeb3HeatRankBoards','getBinanceWeb3AddressPnlRank'],anchor:'.app-page-header'},
    {path:'/indicators/equities',keys:['getCatalog'],anchor:'.eq-search-row'},
    {path:'/research',keys:['getWorkbench'],anchor:'.app-page-header',live:true},
    {path:'/research/signals',keys:['listSignals','getSignalStats'],anchor:'.app-title'},
    {path:'/research/screeners',keys:['listScreeners'],anchor:'.app-title'},
    {path:'/research/assets/BTC~USDT',keys:['getAsset'],anchor:'.app-page-header'},
    {path:'/tools/compare',keys:['getContract'],anchor:'.compare-config'},
    {path:'/tools/dca',keys:['getContract'],anchor:'.dca-configuration form'},
    {path:'/tools/halving',keys:['getPriceHistory','getCurrentPrice','getBitcoinHalving'],anchor:'.halving-chart-panel'},
    {path:'/settings',keys:['getLlmConfig','getConfig'],anchor:'#settings-runtime',provider:'custom'},
    {path:'/system/data-health',keys:['getDataHealth'],anchor:'.health-history-form'},
  ]
  try {
    await page.viewport(width,height);await page.evaluate(prepare)
    const results=await page.evaluate(`
      const results=[];
      for(const item of input){
        if(item.provider){const {systemApi}=await import('/src/modules/system/api.ts');stub(systemApi,'getLlmConfig',{
          provider:item.provider,apiKeySet:false,baseUrl:'https://example.com/v1',modelId:'test-model',presets:[{id:'custom',label:'Custom',baseUrl:'',defaultModel:''}]});}
        item.keys.forEach(key=>held[key]=true);await visit(item.path);await settle();
        const main=document.querySelector('#main-content'),root=main.lastElementChild;
        const header=()=>main.querySelector('h1')||main.querySelector('.cw-symbol');
        const before={header:header()?.getBoundingClientRect().top,anchor:main.querySelector(item.anchor)?.getBoundingClientRect().top,
          calls:Object.fromEntries(item.keys.map(key=>[key,calls[key]||0]))};
        await visit('/referrals');item.keys.forEach(release);await settle();await visit(item.path);await settle();
        results.push({path:item.path,same:root===main.lastElementChild,before,
          after:{header:header()?.getBoundingClientRect().top,anchor:main.querySelector(item.anchor)?.getBoundingClientRect().top,
            calls:Object.fromEntries(item.keys.map(key=>[key,calls[key]||0]))},
          alerts:[...main.querySelectorAll('[role=alert]')].map(node=>node.textContent.trim()),live:item.live||false,
          estimate:item.path==='/tools/halving'?main.querySelector('.halving-estimate-date')?.textContent.trim():undefined});
      }
      return {results,errors};
    `,cases)
    assert.deepEqual(results.errors,[])
    const problems=results.results.filter(item=>!item.same||item.alerts.length||item.before.anchor===undefined||item.after.anchor===undefined||
      Math.abs(item.before.header-item.after.header)>1||Math.abs(item.before.anchor-item.after.anchor)>1||
      (!item.live&&JSON.stringify(item.before.calls)!==JSON.stringify(item.after.calls)))
    assert.deepEqual(problems,[],JSON.stringify(problems))
    assert.notEqual(results.results.find(item=>item.path==='/tools/halving').estimate,'—')
  } finally {await page.evaluate('Object.keys(held||{}).forEach(release);app?.unmount()').catch(()=>{});await page.close()}
})


test('model destination changes invalidate stored and unsaved credentials', options, async () => {
  session ??= await browserSession({publicSite:false})
  const page = await session.page(await session.context())
  try {
    const result = await page.evaluate(`
      const {createApp,h,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      const {useSystemSettingsPage}=await import('/src/modules/system/useSystemSettingsPage.ts');
      const {systemApi}=await import('/src/modules/system/api.ts');
      systemApi.getConfig=async()=>({});
      systemApi.getLlmConfig=async()=>({provider:'custom',apiKeySet:true,apiKeyPreview:'old',baseUrl:'https://one.test/v1',modelId:'x',presets:[]});
      let s;
      const app=createApp({setup(){s=useSystemSettingsPage();return ()=>h('div')}}).use(i18n);app.mount('#app');
      await nextTick();await nextTick();
      s.form.modelId='y';const ok=s.canSave.value;
      s.apiKeyDraft.value='unsaved';s.form.baseUrl='https://two.test/v1';
      const a=[ok,s.canSave.value,s.form.apiKeyPreview,s.apiKeyDraft.value];
      s.apiKeyDraft.value='new';a.push(s.canSave.value);s.form.provider='openai';a.push(s.canSave.value);
      app.unmount();return a;
    `)
    assert.deepEqual(result,[true,false,'','',true,false])
  } finally { await page.close() }
})
