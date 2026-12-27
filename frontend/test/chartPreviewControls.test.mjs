import assert from 'node:assert/strict'
import test from 'node:test'
import { writeFile } from 'node:fs/promises'
import { browserSession } from './helpers/browserSession.mjs'

test('native market previews share live feeds, keep interactive tools and release hidden and closed charts', {
  timeout: 60_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1',
}, async () => {
  // The first evaluation imports the lazy chart, subscribes and opens its menu.
  const session=await browserSession(),page=await session.page(await session.context(),{evaluateTimeout:30_000})
  try {
    await page.viewport(1280,900)
    const initial=await page.evaluate(`
      const {createApp,h,reactive,KeepAlive,nextTick,createRouter,createMemoryHistory}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';window.i18n=i18n;
      window.theme=(await import('/src/composables/useTheme.ts')).useTheme().theme;theme.value='dark';await import('/src/style.css');
      const {chartApi}=await import('/test/helpers/chartApi.ts');
      window.catalog=[['BTC','spot'],['ETH','spot'],['ETH','usdm']].map(([base,market])=>({id:'binance:'+market+':'+base+'USDT',symbol:base+'USDT',name:base+'/USDT',exchange:'binance',market,
        currency:'USDT',timezone:'Etc/UTC',session:'24x7',metadata:{mintick:.01,basecurrency:base},timeframes:['1m','5m','15m','30m','1h','4h','1d']}));
      window.catalogReads=[];chartApi.symbols=async symbol=>{catalogReads.push(symbol);return catalog};chartApi.documents=async()=>[];
      window.requests=[];chartApi.bars=async query=>{requests.push({...query});const step={'1m':60000,'5m':300000,'15m':900000,'30m':1800000,'1h':3600000,'4h':14400000,'1d':86400000}[query.timeframe];
        const end=Math.floor(Number(query.end??Date.now())/step)*step,start=query.start??end-(query.limit-1)*step;
        const count=Math.min(query.limit,Math.floor((end-start)/step)+1);
        return {symbol:catalog.find(item=>item.id===query.symbol),timeframe:query.timeframe,source:'fixture',bars:Array.from({length:count},(_,i)=>({time:start+i*step,closeTime:start+(i+1)*step,
          open:100+i%10,high:112,low:98,close:101+i%10,volume:20,closed:start+(i+1)*step<=Date.now()}))}};
      window.messages=[];window.sockets=[];
      window.WebSocket=class {static OPEN=1;static CONNECTING=0;readyState=0;constructor(){sockets.push(this);setTimeout(()=>{this.readyState=1;this.onopen?.()},0)}
        send(raw){messages.push(JSON.parse(raw))}close(){this.readyState=3;this.onclose?.()}};
      const Dialog=(await import('/src/components/market/BinanceSymbolChartDialog.vue')).default;
      window.previewProps=reactive({open:true,market:'usdm',marketLabel:'U 本位',title:'ETH/USDT',symbol:'ETHUSDT'});
      const Preview={setup:()=>()=>h(Dialog,{...previewProps,onClose:()=>previewProps.open=false})};
      window.router=createRouter({history:createMemoryHistory(),routes:[{path:'/',name:'Dashboard',component:{render:()=>null}}]});await router.push('/');await router.isReady();
      window.errors=[];window.addEventListener('error',event=>errors.push(event.message));window.addEventListener('unhandledrejection',event=>errors.push(String(event.reason)));
      document.querySelector('#app').style.cssText='width:100vw;height:100dvh';window.state=reactive({active:true});
      window.app=createApp({setup:()=>()=>h(KeepAlive,null,{default:()=>state.active?h(Preview):h({render:()=>h('p','away')})})}).use(i18n).use(router);
      app.config.errorHandler=error=>errors.push(String(error));app.mount('#app');
      window.wait=async check=>{const end=performance.now()+8000;while(!check()){if(performance.now()>end)throw Error('Preview did not settle: '+check+' '+errors.join(';')+' '+[...document.querySelectorAll('[role=menu],[popover],[class*=menu]')].map(n=>n.className+':'+n.textContent.slice(0,150)).join('|'));await new Promise(r=>setTimeout(r,20))}};
      window.settle=async()=>{await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
      window.preview=()=>{const value=document.querySelector('.market-chart').__vueParentComponent.exposed;return {...value,chart:value.chart.value,workspace:value.workspace.value}};
      await wait(()=>document.querySelector('.market-chart')&&preview().isReady());await settle();await wait(()=>messages.some(item=>item.type==='subscribe'));
      window.chart=preview().chart;window.cell=preview().workspace.active;
      window.renderer=(await import('/src/modules/chartWorkspace/chartPresentation.ts')).WorkspaceRenderer.forHost(cell.host);
      window.stream=(await import('/src/modules/chartWorkspace/marketStream.ts')).sharedMarketStream;
      window.plot=renderer.cursorSurface.canvas;
      window.openMenu=async()=>{const r=plot.getBoundingClientRect();plot.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:r.left+100,clientY:r.top+140}));await settle();await wait(()=>document.querySelector('.vela-menu[data-state="open"]'));return document.querySelector('.vela-menu[data-state="open"]')};
      const menu=await openMenu();
      return {engine:chart.renderer.name,menu:menu.textContent,icons:[...menu.querySelectorAll('[data-vei-id]')].every(item=>!!item.querySelector('svg')),
        identity:chart.market.symbol,timeframe:chart.market.timeframe,feed:stream.inspect(),catalogReads,
        initial:requests.map(q=>[q.symbol,q.timeframe,q.limit]),subscription:messages.find(m=>m.type==='subscribe').timeframe,errors};
    `)
    assert.equal(initial.engine,'native');assert.match(initial.identity,/binance:usdm:ETHUSDT$/);assert.equal(initial.timeframe,'5')
    assert.deepEqual(initial.initial,[['binance:usdm:ETHUSDT','5m',288]]);assert.deepEqual(initial.catalogReads,[]);assert.equal(initial.subscription,'5m')
    assert.match(initial.menu,/重置图表视图/);assert.match(initial.menu,/设置/);assert.equal(initial.icons,true)
    assert.deepEqual(initial.feed,{channels:1,listeners:1,connected:true});assert.deepEqual(initial.errors,[])
    const live=await page.evaluate(`
      document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));await settle();
      const sub=messages.findLast(item=>item.type==='subscribe'),last=renderer.priceBars.at(-1),calls=requests.length;
      sockets[0].onmessage({data:JSON.stringify({type:'bar',symbol:sub.symbol,timeframe:sub.timeframe,generation:sub.generation,sequence:1,live:true,observed_at:Date.now(),bar:{...last,close:111,high:115}})});
      await settle();const updated=renderer.latestPrice;
      const emaButton=[...document.querySelectorAll('.cw-indicator-shortcuts button')].find(button=>button.textContent==='EMA');
      emaButton.click();await settle();
      const ema=chart.indicators().find(handle=>handle.nativeType==='ema');
      emaButton.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}));
      await settle();await wait(()=>document.querySelector('.cw-ma-settings'));
      document.querySelector('.cw-ma-add').click();const row=document.querySelector('.cw-ma-row:not(.cw-ma-head):last-child');
      const length=row.querySelector('[data-field=length]');length.value='50';length.dispatchEvent(new Event('change',{bubbles:true}));
      row.querySelector('[data-field=width]').click();row.querySelector('[data-width="4"]').click();
      await settle();const widths=renderer.readFeature('opentrading.indicatorPicking').geometry(ema.id).map(line=>line.width);
      const settings=document.querySelector('.vela-ind-dialog'),bounds=settings.getBoundingClientRect(),hostBounds=document.querySelector('.market-chart').getBoundingClientRect();
      const compact=bounds.left>=hostBounds.left&&bounds.right<=hostBounds.right+1&&bounds.height<=hostBounds.height;
      settings.querySelectorAll('.vela-dialog-footer button')[2].click();await settle();
      await openMenu();document.querySelector('.vela-menu[data-state="open"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await settle();
      const parentOpen=previewProps.open,host=document.querySelector('.market-chart-host');host.focus();
      host.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}));await settle();
      const keyboard=!!document.querySelector('.vela-menu[data-state="open"]');document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));await settle();
      const lineCount=chart.inspect().totals.series;chart.drawings.add('hline',{price:105});await settle();
      return {updated,lineCount,widths,compact,parentOpen,keyboard,drawings:chart.drawings.toJSON().drawings?.length??chart.drawings.toJSON().length,extra:requests.length-calls,same:preview().chart===chart,errors};
    `)
    assert.equal(live.updated,111);assert.deepEqual(live.widths,[1,4]);assert.equal(live.compact,true);assert.equal(live.parentOpen,true);assert.equal(live.keyboard,true);assert.ok(live.lineCount>=1);assert.equal(live.extra,0);assert.equal(live.same,true);assert.deepEqual(live.errors,[])
    if(process.env.OPENTRADING_PREVIEW_SCREENSHOT) await writeFile(process.env.OPENTRADING_PREVIEW_SCREENSHOT,await page.screenshot())
    const switched=await page.evaluate(`
      chart.renderer.set('autoScale',false);await settle();
      previewProps.market='spot';previewProps.marketLabel='现货';await settle();await wait(()=>preview().isReady()&&chart.market.symbol.includes(':spot:'));
      const count=requests.length;await new Promise(r=>setTimeout(r,5200));
      return {same:preview().chart===chart,autoScale:chart.renderer.get('autoScale'),feed:stream.inspect(),polls:requests.length-count,catalogReads,requests:requests.map(q=>[q.symbol,q.timeframe,q.limit]),span:chart.getVisibleRange().to-chart.getVisibleRange().from,
        viewport:renderer.readFeature('opentrading.priceTimeline').viewport,spacing:renderer.defaultCandleSpacing,errors};
    `)
    assert.equal(switched.autoScale,true);assert.deepEqual(switched.catalogReads,[])
    assert.deepEqual(switched.requests,[['binance:usdm:ETHUSDT','5m',288],['binance:spot:ETHUSDT','5m',288]])
    assert.equal(switched.same,true);assert.equal(switched.viewport.barSpacing,switched.spacing);assert.equal(switched.viewport.rightOffset,6);assert.ok(switched.span<288*300000);assert.equal(switched.polls,0);assert.equal(switched.feed.channels,1);assert.deepEqual(switched.errors,[])
    const older=await page.evaluate(`
      const oldest=renderer.priceBars[0].time;
      chart.setVisibleRange({from:oldest-20*300000,to:oldest+20*300000});
      await wait(()=>renderer.priceBars[0]?.time<oldest);
      return requests.slice(2).map(q=>[q.symbol,q.timeframe,q.end<=oldest]);
    `)
    assert.ok(older.length>0)
    for(const row of older)assert.deepEqual(row,['binance:spot:ETHUSDT','5m',true])
    const periods=await page.evaluate(`
      const toolbar=document.querySelector('.binance-chart-toolbar'),native=toolbar.querySelector('.vela-widget-topbar');
      const buttons=[...toolbar.querySelectorAll('.binance-periods button')];
      const layout=[native.querySelector('.vela-widget-style').offsetWidth>0,toolbar.offsetHeight<=56,
        toolbar.querySelector('.binance-chart-tools').scrollWidth<=toolbar.querySelector('.binance-chart-tools').clientWidth+1,
        toolbar.querySelector('h3').offsetWidth<=1,!document.querySelector('.market-chart-host .vela-widget-topbar')];
      const shown=buttons.filter(b=>b.offsetWidth).map(b=>b.textContent.trim());
      const current=()=>buttons.find(b=>b.getAttribute('aria-pressed')==='true').textContent.trim();
      const style=native.querySelector('.vela-widget-style');style.click();await settle();
      const menuOpen=!!document.querySelector('.cw-chart-style-menu:popover-open');
      style.click();await settle();
      const start=requests.length,active=[current()];
      for(const [tf,expected] of [['15m','15'],['30m','30'],['1m','1'],['4h','240'],['1d','D'],['1h','60']]){
        buttons.find(b=>b.textContent.trim()===tf).click();await settle();
        await wait(()=>preview().isReady()&&chart.market.timeframe===expected&&messages.findLast(m=>m.type==='subscribe')?.timeframe===tf);
        active.push(current());
      }
      previewProps.symbol='BTCUSDT';previewProps.title='BTC/USDT';await settle();
      await wait(()=>preview().isReady()&&chart.market.symbol.endsWith(':BTCUSDT'));
      const link=toolbar.querySelector('a').getAttribute('href');
      return {shown,layout,menuOpen,active,queries:requests.slice(start).map(q=>[q.symbol,q.timeframe]),
        current:chart.market.timeframe,linked:link.includes('timeframe=1h'),same:preview().chart===chart,channels:stream.inspect().channels,errors};
    `)
    const intervals=['15m','30m','1m','4h','1d','1h']
    assert.deepEqual(periods,{shown:['1m','5m','15m','30m','1h','4h','1d'],layout:[true,true,true,true,true],menuOpen:true,active:['5m',...intervals],
      queries:[...intervals.map(tf=>['binance:spot:ETHUSDT',tf]),['binance:spot:BTCUSDT','1h']],
      current:'60',linked:true,same:true,channels:1,errors:[]})
    const hidden=await page.evaluate(`
      state.active=false;await settle();const paused=stream.inspect(),count=requests.length;
      await new Promise(r=>setTimeout(r,250));const background=requests.length-count;
      state.active=true;await settle();await wait(()=>stream.inspect().channels===1);
      const resumed={same:preview().chart===chart,feed:stream.inspect()};
      Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));await settle();const tabHidden=stream.inspect();
      Object.defineProperty(document,'hidden',{configurable:true,value:false});document.dispatchEvent(new Event('visibilitychange'));await settle();await wait(()=>stream.inspect().channels===1);
      previewProps.open=false;await settle();await wait(()=>stream.inspect().channels===0);
      return {paused,background,resumed,tabHidden,closed:stream.inspect(),errors};
    `)
    assert.equal(hidden.paused.channels,0);assert.equal(hidden.tabHidden.channels,0);assert.equal(hidden.background,0);assert.equal(hidden.resumed.same,true);assert.equal(hidden.resumed.feed.channels,1);assert.equal(hidden.closed.channels,0);assert.deepEqual(hidden.errors,[])
    await page.viewport(390,780)
    const mobile=await page.evaluate(`
      previewProps.open=true;theme.value='light';await settle();await wait(()=>document.querySelector('.market-chart')&&preview().isReady());
      const select=document.querySelector('.binance-period-select'),initial=select.value;
      select.value='15m';select.dispatchEvent(new Event('change'));await settle();
      await wait(()=>preview().isReady()&&preview().chart.market.timeframe==='15');
      return {fits:document.documentElement.scrollWidth<=innerWidth,engine:preview().chart.renderer.name,
        visible:select.offsetWidth>0,initial,period:requests.at(-1).timeframe,errors};
    `)
    assert.deepEqual(mobile,{fits:true,engine:'native',visible:true,initial:'5m',period:'15m',errors:[]})
  }finally{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await session.close()}
})

test('Web3 previews preserve chain identity and address case, recover chart errors and keep small prices precise', {
  timeout: 45_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1',
}, async () => {
  const session=await browserSession(),page=await session.page(await session.context())
  try {
    await page.viewport(1440,900)
    const initial=await page.evaluate(`
      const {createApp,h,reactive,nextTick,createRouter,createMemoryHistory}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';await import('/src/style.css');
      const {chartApi}=await import('/test/helpers/chartApi.ts');window.requests=[];window.fail=false;
      window.address='0x'+'ab'.repeat(20);window.solana='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
      const symbol=(platform,address)=>({id:'web3:'+platform+':'+address,symbol:address,name:'TOKEN/USD',exchange:platform,market:'web3',currency:'USD',
        timezone:'Etc/UTC',session:'24x7',metadata:{platform,contract_address:address,basecurrency:'TOKEN',mintick:1e-12},timeframes:['5m','15m','1h','4h','1d']});
      const catalog=[symbol('bsc',address),symbol('ethereum',address),symbol('solana',solana)];
      chartApi.symbols=async()=>catalog;chartApi.bars=async query=>{requests.push({...query});if(fail)throw Error('fixture chart unavailable');
        const step=query.timeframe==='1h'?3600000:900000,end=Math.floor(query.end/step)*step;
        return {symbol:catalog.find(row=>row.id===query.symbol),source:'fixture',bars:Array.from({length:Number(query.limit)},(_,i)=>({
          time:end-(query.limit-i)*step,closeTime:end-(query.limit-i-1)*step,open:1e-9,high:1.5e-9,low:.7e-9,close:1.2e-9,volume:10,closed:true}))}};
      window.messages=[];window.WebSocket=class{static OPEN=1;readyState=0;constructor(){setTimeout(()=>{this.readyState=1;this.onopen?.()},0)}send(raw){messages.push(JSON.parse(raw))}close(){this.readyState=3;this.onclose?.()}};
      window.props=reactive({inline:true,open:true,token:{chain_id:'56',platform:'bsc',contract_address:address.toUpperCase(),symbol:'TOKEN'},
        interval:'15min',intervals:['5min','15min','1h','4h','1d'],detailLoading:false,detailError:'audit fixture unavailable',dynamic:null,audit:null,
        formatScore:String,formatPrice:String,formatSigned:String,formatCompact:String,valueTone:()=>''});
      const router=createRouter({history:createMemoryHistory(),routes:[{path:'/',name:'Dashboard',component:{render:()=>null}}]});await router.push('/');await router.isReady();
      window.errors=[];window.addEventListener('error',event=>errors.push(event.message));
      const Dialog=(await import('/src/components/market/BinanceWeb3TokenDialog.vue')).default;
      const {INDICATOR_PREFERENCES_PREFIX}=await import('/src/modules/chartWorkspace/indicatorPreferences.ts');
      localStorage.setItem(INDICATOR_PREFERENCES_PREFIX+'native:ema', JSON.stringify({version:1,instances:[{inputs:{length:37},props:{}}]}));
      const ToastHost=(await import('/src/components/AppToastHost.vue')).default;
      window.app=createApp({setup:()=>()=>[h(Dialog,props),h(ToastHost)]}).use(i18n).use(router);app.config.errorHandler=error=>errors.push(String(error));app.mount('#app');
      window.wait=async check=>{const end=performance.now()+6000;while(!check()){if(performance.now()>end)throw Error('Web3 chart did not settle: '+check+' '+errors.join(';'));await new Promise(r=>setTimeout(r,20))}};
      window.settle=async()=>{await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
      window.preview=()=>{const raw=document.querySelector('.market-chart').__vueParentComponent.exposed;return {...raw,chart:raw.chart.value,workspace:raw.workspace.value}};
      await wait(()=>document.querySelector('.market-chart')&&preview().isReady());await settle();window.chart=preview().chart;chart.drawings.add('hline',{price:1e-9});await settle();
      window.renderer=(await import('/src/modules/chartWorkspace/chartPresentation.ts')).WorkspaceRenderer.forHost(preview().workspace.active.host);
      const volume=chart.indicators().some(h=>h.nativeType==='volume');
      const emaButton=[...document.querySelectorAll('.cw-indicator-shortcuts button')].find(b=>b.textContent==='EMA');
      emaButton.click();await settle();
      const ema=chart.indicators().find(h=>h.nativeType==='ema').inputValues().length;
      return {volume,ema,id:chart.market.symbol,engine:chart.renderer.name,price:renderer.latestPrice,audit:document.querySelector('[role=alert]').textContent,errors};
    `)
    assert.equal(initial.volume,false);assert.equal(initial.ema,37)
    assert.equal(initial.engine,'native');assert.match(initial.id,/web3:bsc:0x(?:ab){20}$/);assert.equal(initial.price,1.2e-9);assert.match(initial.audit,/audit fixture unavailable/);assert.deepEqual(initial.errors,[])
    const switched=await page.evaluate(`
      chart.renderer.set('autoScale',false);await settle();
      props.token={...props.token,platform:'ethereum',chain_id:'1'};await settle();await wait(()=>document.querySelector('.market-chart')&&preview().isReady()&&chart.market.symbol.includes('ethereum'));
      const ethereum=chart.market.symbol,foreignDrawings=chart.drawings.toJSON().drawings.length,scaleCleared=chart.renderer.get('autoScale');
      props.token={...props.token,platform:'bsc',chain_id:'56'};await settle();await wait(()=>document.querySelector('.market-chart')&&preview().isReady()&&chart.market.symbol.includes(':bsc:'));
      const restoredDrawings=chart.drawings.toJSON().drawings.length;props.token={...props.token,platform:'solana',chain_id:'CT_501',contract_address:solana};await settle();
      await wait(()=>document.querySelector('.market-chart')&&preview().isReady()&&chart.market.symbol.endsWith(solana));
      return {ethereum,foreignDrawings,restoredDrawings,scaleCleared,solana:chart.market.symbol,same:preview().chart===chart,ids:[...new Set(requests.map(row=>row.symbol))],errors};
    `)
    assert.equal(switched.scaleCleared,true)
    assert.equal(switched.foreignDrawings,0);assert.equal(switched.restoredDrawings,1);assert.match(switched.ethereum,/web3:ethereum:0x(?:ab){20}$/);assert.match(switched.solana,/web3:solana:EPjFWdd/);assert.equal(switched.same,true);assert.equal(switched.ids.length,3);assert.deepEqual(switched.errors,[])
    const recovery=await page.evaluate(`
      fail=true;props.interval='1h';await settle();await wait(()=>document.querySelector('.market-chart-error'));
      const message=document.querySelector('.market-chart-error').textContent;fail=false;document.querySelector('.market-chart-error button').click();
      await settle();await wait(()=>document.querySelector('.market-chart')&&preview().isReady()&&!document.querySelector('.market-chart-error'));
      return {message,same:preview().chart===chart,timeframe:chart.market.timeframe,price:renderer.latestPrice,errors};
    `)
    assert.match(recovery.message,/fixture chart unavailable/);assert.equal(recovery.same,true);assert.equal(recovery.timeframe,'60');assert.equal(recovery.price,1.2e-9);assert.deepEqual(recovery.errors,[])
    await page.viewport(390,780)
    const narrow=await page.evaluate(`await settle();const plot=document.querySelector('.market-chart').getBoundingClientRect();return {fits:document.documentElement.scrollWidth<=innerWidth,height:plot.height,errors}`)
    assert.equal(narrow.fits,true);assert.ok(narrow.height>=280);assert.deepEqual(narrow.errors,[])
  } finally {await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await session.close()}
})
