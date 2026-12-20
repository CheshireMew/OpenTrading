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
  const {strategyComparisonApi}=await import('/src/modules/tools/strategyComparisonApi.ts');
  stub(strategyComparisonApi,'status',{status:'not_started',symbol:'binance:spot:BTCUSDT',timeframe:'4h',accounts:[],can_start:true,can_stop:false});
  stub(systemApi,'getBinanceAccount',{configured:false,markets:['spot','usdm'],historyDays:30});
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
    {name:'BinanceMarket',values:{activeView:'rankings',activeRank:'spot',query:'BTC',filtersOpen:true,minRisePct:12.5,mode:'all',marketFilter:'usdm',autoRefresh:false,chartTimeframe:'4h',spotSort:{field:'quote_volume',direction:'asc'},contractSort:{field:'funding_rate_pct',direction:'asc'}}},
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
          if(value&&typeof value==='object')for(const [field,next] of Object.entries(value)){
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
      stub(binanceMarketApi,'getBinanceMarketPage',{monitor:{items:[],updated_at:Date.now(),summary:{monitored_count:0,natural_count:0,momentum_count:0,focus_count:0}},spot_boards:{price_change_pct_desc:{items:[row]}},contract_boards:{price_change_pct_desc:{items:[{...row,market:'usdm'}]}},load_errors:[],refresh_status:{monitor_ready:true,boards_ready:true,snapshot_ready:true}});
      stub(binanceWeb3Api,'getBinanceWeb3HeatRankBoards',{boards:{heat_score_desc:{items:[{rank:1,symbol:'TEST',chain_id:'56',platform:'bsc',contract_address:'0x1234567890',heat_score:90,metrics:{price:1,percent_change_24h:12,market_cap:1000000,liquidity:500000}}]}}});
      stub(binanceWeb3Api,'getBinanceWeb3AddressPnlRank',{items:[{address:'0x1234567890',rank:1,chain_id:'56',win_rate:.75,pnl:500,pnl_percent:12}]});
      window.tableState=selector=>document.querySelector(selector||'#main-content > :last-child').__vueParentComponent.setupState;
    `)
    const cases=[
      {name:'BinanceMarket',setup:`s.activeView='rankings';s.activeRank='spot'`,layouts:['table','split']},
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
      stub(chartApi,'symbols',[...infos,perpetual,tokenSymbol]);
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
      const contract=reactive({open:true,market:'usdm',marketLabel:'合约',title:'BTC/USDT',symbol:'BTCUSDT',timeframe:'1h',timeframes:['15m','1h','4h','1d'],contractDetailLoading:true,contractDetail:null,contractDetailError:''});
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
