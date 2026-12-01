import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'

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
  window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
  window.calls={};window.held={};window.pending={};window.requests={};
  window.stub=(owner,name,value,key=name)=>{owner[name]=(...args)=>{
    calls[key]=(calls[key]||0)+1;
    (requests[key]??=[]).push(args);
    const response=()=>structuredClone(typeof value==='function'?value(...args):value);
    return held[key]?new Promise(resolve=>(pending[key]??=[]).push(()=>resolve(response()))):Promise.resolve(response());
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
  const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
  const infos=['BTC','ETH'].map(base=>({id:'binance:spot:'+base+'USDT',symbol:base+'USDT',name:base+'/USDT',exchange:'binance',market:'spot',currency:'USDT',
    timezone:'Etc/UTC',session:'24x7',timeframes:['15m','1h','1d'],metadata:{mintick:.01,pricescale:100,minmove:1,pointvalue:1,mincontract:.001}}));
  const end=Math.floor(Date.now()/86400000)*86400000;
  const bars=Array.from({length:48},(_,i)=>({time:end-(48-i)*86400000,closeTime:end-(47-i)*86400000,open:100+i,high:103+i,low:98+i,close:101+i,volume:10,closed:true}));
  window.infos=infos;
  stub(chartApi,'symbols',infos);stub(chartApi,'searchSymbols',infos);stub(chartApi,'quotes',[]);stub(chartApi,'documents',[]);
  stub(chartApi,'save',(kind,id,body)=>({id,name:body.name,version:1,data:body.data,updated_at:Date.now()}));
  stub(chartApi,'bars',q=>({symbol:infos.find(item=>item.id===q.symbol)||infos[0],timeframe:q.timeframe,source:'test',bars:bars.filter(row=>q.end===undefined||row.time<=q.end)}));
  stub(chartApi,'runs',[]);stub(chartApi,'run',{});stub(chartApi,'capabilities',{supported:[],limited:[],unsupported:[]});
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
      return {before,after:document.querySelector('.cw-symbol').textContent};
    `)
    assert.equal(chart.after,chart.before,JSON.stringify(chart))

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
    assert.deepEqual(edited.lengths,[20,60]);assert.equal(edited.saved,1);assert.deepEqual(edited.errors,[])
    const returned=await page.evaluate(`
      const original=chartState().workspace;
      await visit('/referrals');await visit('/');await settle();await openEma();
      const lengths=[...document.querySelectorAll('.cw-ma-row:not(.cw-ma-head) input[data-field=length]')].map(input=>Number(input.value));
      document.querySelectorAll('.vela-ind-dialog .vela-dialog-footer button')[1].click();await settle();
      await chartState().layoutsController.saveNow();
      return {same:chartState().workspace===original,lengths,retained:JSON.stringify(chartState().workspace.active.chart.indicators().find(h=>h.nativeType==='ema').inputValues())===JSON.stringify(emaInputs),errors};
    `)
    assert.equal(returned.same,true);assert.deepEqual(returned.lengths,[20,60]);assert.equal(returned.retained,true);assert.deepEqual(returned.errors,[])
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
    assert.deepEqual(reloaded.lengths,[20,60]);assert.equal(reloaded.retained,true);assert.equal(reloaded.painted,2);assert.deepEqual(reloaded.errors,[])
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
      await visit('/indicators/equities');await wait(()=>document.querySelector('#eq-search-input'));
      const searchInput=document.querySelector('#eq-search-input');searchInput.value='Apple';searchInput.dispatchEvent(new Event('input',{bubbles:true}));await settle();
      await visit('/referrals');await visit('/indicators/equities');const search=document.querySelector('#eq-search-input').value;
      await visit('/research/assets/BTC~USDT');await settle();state().timeframe='4h';await settle();
      const timeframe=requests.getAsset.at(-1)[1],assetCalls=calls.getAsset;
      await visit('/referrals');await visit('/research/assets/BTC~USDT');await settle();
      const sameTimeframe=state().timeframe==='4h'&&calls.getAsset===assetCalls;
      return {thesis,screener,filter,settings,search,timeframe,sameTimeframe,errors};
    `)
    assert.deepEqual(result,{thesis:'还没保存的研究观点',screener:'还没保存的筛选器',filter:'ETH',settings:'test-local-draft',search:'Apple',
      timeframe:'4h',sameTimeframe:true,errors:[]})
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
      stub(binanceMarketApi,'getBinanceMarketPage',()=>({monitor:{items:[],updated_at:Date.now(),summary:{monitored_count:0}},
        spot_boards:{quote_volume_desc:{items:[]}},contract_boards:{quote_volume_desc:{items:[]}},load_errors:[],
        refresh_status:{monitor_ready:calls.getBinanceMarketPage>1,boards_ready:true,snapshot_ready:true,refreshing:true}}));
      held.getBinanceMarketPage=true;await visit('/indicators/binance-market');await settle();
      const initial=calls.getBinanceMarketPage;await visit('/referrals');release('getBinanceMarketPage');await settle();
      const marketPaused=[...timers.values()].every(delay=>delay!==60000);
      await visit('/indicators/binance-market');await settle();const marketResumed=calls.getBinanceMarketPage;
      const emptyBoard=document.querySelector('.binance-market-page .app-responsive-table');
      held.getBinanceMarketPage=true;
      const marketState=document.querySelector('#main-content').lastElementChild.__vueParentComponent.setupState;
      void marketState.fetchData();await settle();
      const keptEmpty=emptyBoard?.isConnected&&document.querySelectorAll('.binance-market-page .app-skeleton-row').length===0;
      await visit('/referrals');release('getBinanceMarketPage');await settle();
      await visit('/tools/halving');await settle();const halvingActive=[...timers.values()].filter(delay=>[15000,60000,1800000].includes(delay)).length;
      await visit('/referrals');await settle();const halvingPaused=[...timers.values()].every(delay=>![15000,60000,1800000].includes(delay));
      return {initial,marketPaused,marketResumed,keptEmpty,halvingActive,halvingPaused,errors};
    `)
    assert.deepEqual(result,{initial:1,marketPaused:true,marketResumed:2,keptEmpty:true,halvingActive:3,halvingPaused:true,errors:[]})
  } finally {await page.evaluate('Object.keys(held||{}).forEach(release);app?.unmount()').catch(()=>{});await page.close()}
})

for(const [width,height] of [[1764,932],[390,900]]) test(`slow page reads keep headers and controls in place at ${width}px`,options,async()=>{
  session ??= await browserSession({publicSite:false});installResponses()
  const page=await session.page(await session.context())
  const cases=[
    {path:'/',keys:['bars'],anchor:'.cw-symbol',live:true},
    {path:'/indicators/asset-observation',keys:['symbols'],anchor:'.observation-header'},
    {path:'/indicators/macro-signals/bitcoin',keys:['getIndicators'],anchor:'.signal-toolbar'},
    {path:'/indicators/binance-market',keys:['getBinanceMarketPage'],anchor:'.app-workspace-header'},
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
