export async function mountWorkspace(page,{persistDocuments=false}={}) {
  return page.evaluate(`
    const {createApp,nextTick,createRouter,createMemoryHistory}=await import('/test/helpers/vuePage.ts');
    const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
    const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
    const {OpenTradingProvider}=await import('/src/modules/chartWorkspace/provider.ts');
    const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
    await import('/src/style.css');
    const periods=['1m','5m','15m','30m','1h','4h','1d','1w','1M'];
    window.catalog=['BTC','ETH'].map(coin=>({id:'binance:spot:'+coin+'USDT',symbol:coin+'USDT',name:coin+'/USDT',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:periods,metadata:{mintick:.01,basecurrency:coin}}));
    catalog.push({id:'yahoo:fx:EURUSD',symbol:'EURUSD',name:'EUR/USD',exchange:'yahoo',market:'fx',currency:'USD',timezone:'Etc/UTC',session:'24x7',timeframes:['1d','1w','1M'],metadata:{mintick:.0001}});
    window.queries=[];window.errors=[];
    const bars=async query=>{
      queries.push({...query});const info=catalog.find(s=>s.id===query.symbol);
      if(!info?.timeframes.includes(query.timeframe))throw Error('Unsupported fixture interval');
      const step={'1m':60000,'5m':300000,'15m':900000,'30m':1800000,'1h':3600000,'4h':14400000,'1d':86400000,'1w':604800000,'1M':2678400000}[query.timeframe];
      const end=Math.floor((query.end??Date.now())/step)*step,first=query.start??end-(query.limit??200)*step;
      const count=Math.min(query.limit??200,Math.max(0,Math.floor((end-first)/step))),base=info.symbol.startsWith('ETH')?200:100;
      return {symbol:info,timeframe:query.timeframe,source:'fixture',bars:Array.from({length:count},(_,i)=>({time:first+i*step,closeTime:first+(i+1)*step,open:base,high:base+2,low:base-1,close:base+1,volume:20,closed:true}))};
    };
    chartApi.symbols=async()=>catalog;chartApi.bars=bars;chartApi.replayBars=bars;
    if(!input?.persistDocuments){
      chartApi.documents=async kind=>kind==='watchlists'?[{id:'default',version:1,name:'我的自选',data:{symbols:catalog.map(s=>s.id)}}]:[];
      chartApi.save=async(kind,id,body)=>({id,version:(body.expected_version??0)+1,name:body.name,data:body.data});
    }
    chartApi.quotes=async ids=>ids.map(id=>({id,price:id.includes('ETH')?201:101,updated_at:Date.now()}));
    chartApi.runs=async()=>[];chartApi.runPage=async()=>({items:[],total:0,offset:0,limit:20});
    chartApi.records=async()=>({items:[],total:0,offset:0});
    OpenTradingProvider.prototype.subscribe=()=>()=>{};
    document.querySelector('#app').style.cssText='height:100dvh;width:100vw';
    const router=createRouter({history:createMemoryHistory(),routes:[{path:'/',name:'Dashboard',component:{template:'<div />'}}]});await router.push('/');await router.isReady();
    window.app=createApp((await import('/src/views/ChartWorkspace.vue')).default).use(i18n).use(router);
    app.config.errorHandler=error=>errors.push(String(error));window.vm=app.mount('#app');
    window.waitFor=async check=>{const end=performance.now()+8000;while(!check()){if(performance.now()>end)throw Error('Workspace did not settle: '+check);await new Promise(resolve=>setTimeout(resolve,10));}};
    window.settle=async()=>{await nextTick();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));};
    window.openTradingSettings=async(section='capital')=>{
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
      if(!document.querySelector('.vela-dialog--settings'))document.querySelector('.vela-bb-settings').click();
      await waitFor(()=>document.querySelector('.cw-paper-settings'));await settle();
      [...document.querySelectorAll('.vela-dialog--settings .vela-sd-tab')].find(tab=>tab.textContent===cw('paperTradingSettingsSection')).click();
      await settle();
      const labels={capital:'paperTotalCapital',costs:'paperCosts',margin:'paperMarginSettings'};
      [...document.querySelectorAll('.cw-paper-sections button')].find(button=>button.textContent===cw(labels[section])).click();await settle();
      return document.querySelector('.cw-paper-settings');
    };
    window.closeTradingSettings=async()=>{document.querySelector('.vela-dialog--settings .vela-dialog-close').click();await settle();};
    await waitFor(()=>vm.$.setupState.workspace&&!document.querySelector('.cw-loading'));
    window.setup=vm.$.setupState;window.workspace=setup.workspace;
    setup.chart.pause();setup.alertsController.pause();setup.listsController.pause();
    await workspace.active.chart.historyComplete();await settle();
    window.renderer=()=>WorkspaceRenderer.forHost(workspace.active.host);
    window.keyboardPeriod=async value=>{
      document.activeElement?.blur();document.querySelector('.vela-workspace').dispatchEvent(new KeyboardEvent('keydown',{key:value[0],bubbles:true}));await settle();
      const field=document.querySelector('.vela-tq-input');field.value=value;field.dispatchEvent(new Event('input',{bubbles:true}));field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    };
    window.replayStart=Math.floor((Date.now()-3*86400000)/3600000)*3600000;
    return errors;
  `,{persistDocuments})
}
