import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout: 60_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }

const prepare = `
  const {createApp,h,reactive,KeepAlive,nextTick,createRouter,createMemoryHistory,createPinia}=await import('/test/helpers/vuePage.ts');
  window.i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
  window.theme=(await import('/src/composables/useTheme.ts')).useTheme().theme;theme.value='dark';await import('/src/style.css');
  const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
  const info={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',currency:'USDT',
    timezone:'Etc/UTC',session:'24x7',timeframes:['15m','1h','1d'],metadata:{mintick:.01,pricescale:100,basecurrency:'BTC'}};
  const ether={...info,id:'binance:spot:ETHUSDT',symbol:'ETHUSDT',name:'ETH/USDT',metadata:{...info.metadata,basecurrency:'ETH'}};
  chartApi.symbols=async()=>[info,ether];chartApi.documents=async()=>[];chartApi.quotes=async()=>[];
  chartApi.save=async(kind,id,body)=>({id,name:body.name,version:1,data:body.data,updated_at:Date.now()});
  chartApi.bars=async q=>{const step={'15m':900000,'1h':3600000,'1d':86400000}[q.timeframe],end=Math.floor(Number(q.end??Date.now())/step)*step;
    return {symbol:q.symbol===ether.id?ether:info,timeframe:q.timeframe,source:'fixture',bars:Array.from({length:1000},(_,i)=>({time:end-(1000-i)*step,
      closeTime:end-(999-i)*step,open:100+i%10,high:112,low:98,close:101+i%10,volume:20,closed:true}))}};
  window.messages=[];window.sockets=[];window.errors=[];
  window.addEventListener('error',e=>errors.push(e.message));window.addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
  window.WebSocket=class {static OPEN=1;static CONNECTING=0;readyState=0;constructor(){sockets.push(this);setTimeout(()=>{this.readyState=1;this.onopen?.()},0)}
    send(raw){messages.push(JSON.parse(raw))}close(){this.readyState=3;this.onclose?.()}};
  const Workspace=(await import('/src/views/ChartWorkspace.vue')).default,Other={render:()=>h('p','another page')};
  window.router=createRouter({history:createMemoryHistory(),routes:[{path:'/',name:'Dashboard',component:Other}]});await router.push('/');await router.isReady();
  document.querySelector('#app').style.cssText='width:100vw;height:100dvh';window.pageState=reactive({active:true});
  window.app=createApp({setup:()=>()=>h(KeepAlive,null,{default:()=>pageState.active?h(Workspace):h(Other)})}).use(i18n).use(createPinia()).use(router);
  app.config.errorHandler=e=>errors.push(String(e));app.mount('#app');
  window.wait=async check=>{const end=performance.now()+8000;while(!check()){if(performance.now()>end)throw Error('Floating chart did not settle: '+check+' '+errors.join(';')+' '+document.body.textContent.slice(-500));await new Promise(r=>setTimeout(r,20))}};
  window.settle=async()=>{await nextTick();await new Promise(r=>setTimeout(r,50))};
  window.vm=document.querySelector('.chart-workspace').__vueParentComponent.setupState;
  await wait(()=>vm.workspace&&!vm.loading);await settle();
  window.workspace=vm.workspace;window.chart=workspace.active.chart;
  window.Renderer=(await import('/src/modules/chartWorkspace/chartPresentation.ts')).WorkspaceRenderer;
  window.renderer=Renderer.forHost(workspace.active.host);
  await wait(()=>renderer.latestPrice>0&&messages.some(m=>m.type==='subscribe'));
  window.surface=document.querySelector('.cw-chart-surface');window.canvas=renderer.cursorSurface.canvas;
  window.visible=node=>!!node&&node.getClientRects().length>0&&getComputedStyle(node).visibility!=='hidden';
  window.floatingChrome='.cw-header,.vela-ws-toolbar,.vela-widget-topbar,.vela-widget-bottombar,.vela-panel,.vela-statusline,.cw-trading-controls,.cw-replay-overlay,button,select,input,[role=menu],[role=dialog]';
  window.previewRenderer=()=>Renderer.forHost(documentPictureInPicture.window.document.querySelector('.cw-chart'));
  window.readFocus=()=>{const doc=documentPictureInPicture.window.document,rect=previewRenderer().cursorSurface.canvas.getBoundingClientRect(),view=doc.defaultView;
    return {chrome:[...doc.querySelectorAll(floatingChrome)].filter(visible).map(node=>node.className||node.tagName),
      bounds:[rect.x,rect.y,rect.width-view.innerWidth,rect.height-view.innerHeight].map(Math.round)}};
  window.readCaption=()=>{const doc=documentPictureInPicture.window.document,label=doc.querySelector('.cw-floating-caption'),rect=label.getBoundingClientRect(),legend=doc.querySelector('[data-vela-pane-at-top]');
    return {text:label.textContent,visible:visible(label),overlaysCanvas:getComputedStyle(label).position==='absolute'&&rect.top>=0&&rect.left>=0&&rect.right<=doc.defaultView.innerWidth&&rect.bottom<doc.defaultView.innerHeight,
      aboveIndicators:!!legend&&rect.bottom<=legend.getBoundingClientRect().top,
      passesThrough:doc.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)!==label}};
  window.readInversion=view=>{const pane=view.scene.panes.get('price');return {
    inverted:view.readFeature('invertScale'),ascending:view.coords.priceToY(112,pane.scale,pane.bounds)>view.coords.priceToY(100,pane.scale,pane.bounds)}};
  window.toggleInversion=async(axis=false)=>{const rect=renderer.cursorSurface.plot.getBoundingClientRect(),pane=renderer.scene.panes.get('price');
    canvas.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,
      clientX:axis?rect.right-10:rect.left+renderer.coords.width*.5,clientY:rect.top+pane.bounds.top+pane.bounds.height*.5}));
    await wait(()=>document.querySelector('[data-vei-id="invert"]'));document.querySelector('[data-vei-id="invert"]').click();await settle()};
`

async function gesture(page, expression) {
  const result = await page.command('Runtime.evaluate', { expression: `(async()=>{${expression}})()`, awaitPromise: true, returnByValue: true, userGesture: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result.value
}

test('the main chart and focused mini window stay visible and live independently', options, async () => {
  session ??= await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    await page.evaluate(`
      chart.addNativeIndicator('ema',{inputs:{period:20}});
      const bars=renderer.priceBars;chart.drawings.add('box',{anchors:[{time:bars.at(-40).time,price:102},{time:bars.at(-20).time,price:108}]});
      await settle();window.savedDrawings=JSON.stringify(chart.drawings.toJSON());window.indicatorCount=chart.indicators().length;
      await toggleInversion();
      const rect=canvas.getBoundingClientRect();window.mainBounds=[rect.x,rect.y,rect.width,rect.height];
    `)
    const opened = await gesture(page, `
      document.querySelector('.cw-floating-toggle').click();await wait(()=>vm.floating.active.value);
      window.pip=window.documentPictureInPicture.window;await wait(()=>previewRenderer()?.latestPrice>0);await settle();
      const rect=canvas.getBoundingClientRect();
      return {same:surface.ownerDocument===document&&canvas.ownerDocument===document&&vm.workspace===workspace,visible:visible(canvas),
        placeholder:!!document.querySelector('.cw-floating-placeholder'),dark:pip.document.documentElement.classList.contains('dark'),
        mainBounds:[rect.x,rect.y,rect.width,rect.height],expectedBounds:mainBounds,
        mainChrome:visible(document.querySelector('.vela-ws-toolbar'))&&visible(document.querySelector('.vela-widget-bottombar')),
        independent:previewRenderer()!==renderer,price:previewRenderer().latestPrice,mainPrice:renderer.latestPrice,
        styles:pip.document.querySelectorAll('style,link[rel=stylesheet]').length,title:pip.document.title,focus:readFocus(),caption:readCaption(),errors};
    `)
    assert.equal(opened.same,true);assert.equal(opened.visible,true);assert.equal(opened.placeholder,false);assert.equal(opened.dark,true)
    assert.equal(opened.mainChrome,true);assert.equal(opened.independent,true);assert.equal(opened.price,opened.mainPrice)
    assert.deepEqual(opened.mainBounds,opened.expectedBounds)
    assert.ok(opened.styles>0);assert.match(opened.title,/BTC\/USDT/);assert.deepEqual(opened.errors,[])
    assert.deepEqual(opened.focus,{chrome:[],bounds:[0,0,0,0]})
    assert.deepEqual(opened.caption,{text:'BTC/USDT · 1 小时',visible:true,overlaysCanvas:true,aboveIndicators:true,passesThrough:true})

    const inversion = await page.evaluate(`
      const current=previewRenderer(),read=()=>({main:readInversion(renderer),mini:readInversion(previewRenderer())});
      const opened=read();await toggleInversion();const normal=read();await toggleInversion(true);const inverted=read();
      return {opened,normal,inverted,same:previewRenderer()===current,errors};
    `)
    const invertedScale={inverted:true,ascending:true},normalScale={inverted:false,ascending:false}
    assert.deepEqual(inversion,{opened:{main:invertedScale,mini:invertedScale},normal:{main:normalScale,mini:normalScale},
      inverted:{main:invertedScale,mini:invertedScale},same:true,errors:[]})

    const background = await gesture(page, `
      pageState.active=false;await settle();
      Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));
      const sub=messages.findLast(m=>m.type==='subscribe'&&m.timeframe==='1h'),last=renderer.priceBars.at(-1);
      sockets[0].onmessage({data:JSON.stringify({type:'bar',symbol:sub.symbol,timeframe:sub.timeframe,generation:sub.generation,sequence:1,
        live:true,observed_at:Date.now(),bar:{...last,close:111,high:115}})});await settle();
      theme.value='light';i18n.global.locale.value='en';await settle();
      await wait(()=>previewRenderer()?.latestPrice===111);
      const previousSize=[pip.innerWidth,pip.innerHeight];pip.resizeTo(800,540);
      await wait(()=>(pip.innerWidth!==previousSize[0]||pip.innerHeight!==previousSize[1])&&readFocus().bounds.every(value=>value===0));
      await settle();
      return {same:vm.workspace===workspace&&surface.ownerDocument===document,connected:previewRenderer().cursorSurface.canvas.isConnected,
        price:renderer.latestPrice,miniPrice:previewRenderer().latestPrice,drawings:JSON.stringify(chart.drawings.toJSON())===savedDrawings,indicators:chart.indicators().length===indicatorCount,
        light:pip.document.documentElement.classList.contains('light'),focus:readFocus(),caption:readCaption().text,size:previewRenderer().cursorSurface.canvas.getBoundingClientRect().width,errors};
    `)
    assert.equal(background.same,true);assert.equal(background.connected,true);assert.equal(background.price,111)
    assert.equal(background.miniPrice,111)
    assert.equal(background.drawings,true);assert.equal(background.indicators,true);assert.equal(background.light,true)
    assert.deepEqual(background.focus,{chrome:[],bounds:[0,0,0,0]});assert.ok(background.size>200);assert.deepEqual(background.errors,[])
    assert.equal(background.caption,'BTC/USDT · 1 hr')

    const period = await page.evaluate(`
      await vm.setPeriod('15');
      const step=view=>{const bars=view?.barsSnapshot;return bars?.length>1?bars.at(-1).time-bars.at(-2).time:0};
      await wait(()=>step(renderer)===900000&&step(previewRenderer())===900000);
      const sub=messages.findLast(m=>m.type==='subscribe'&&m.timeframe==='15m'),last=renderer.barsSnapshot.at(-1);
      sockets[0].onmessage({data:JSON.stringify({type:'bar',symbol:sub.symbol,timeframe:sub.timeframe,generation:sub.generation,sequence:1,
        live:true,observed_at:Date.now(),bar:{...last,close:113,high:115}})});
      await wait(()=>renderer.latestPrice===113&&previewRenderer().latestPrice===113);
      return {main:step(renderer),mini:step(previewRenderer()),mainPrice:renderer.latestPrice,miniPrice:previewRenderer().latestPrice,caption:readCaption().text,errors};
    `)
    assert.deepEqual(period,{main:900000,mini:900000,mainPrice:113,miniPrice:113,caption:'BTC/USDT · 15 min',errors:[]})

    const returned = await page.evaluate(`
      pip.close();await wait(()=>!vm.floating.active.value);await settle();
      const restoredWhileAway=surface.ownerDocument===document;
      delete document.visibilityState;pageState.active=true;await settle();
      const sub=messages.findLast(m=>m.type==='subscribe'&&m.timeframe==='15m'),last=renderer.priceBars.at(-1);
      sockets[0].onmessage({data:JSON.stringify({type:'bar',symbol:sub.symbol,timeframe:sub.timeframe,generation:sub.generation,sequence:2,
        live:true,observed_at:Date.now(),bar:{...last,close:112,high:115}})});await settle();
      return {restoredWhileAway,same:vm.workspace===workspace&&document.querySelector('.cw-chart-surface')===surface,
        placeholder:!!document.querySelector('.cw-floating-placeholder'),visible:canvas.getBoundingClientRect().height>100,
        drawings:JSON.stringify(chart.drawings.toJSON())===savedDrawings,
        restoredChrome:visible(document.querySelector('.vela-ws-toolbar'))&&visible(document.querySelector('.vela-widget-bottombar')),
        price:renderer.latestPrice,errors};
    `)
    assert.deepEqual(returned,{restoredWhileAway:true,same:true,placeholder:false,visible:true,drawings:true,restoredChrome:true,price:112,errors:[]})

    const buttonReturned = await gesture(page, `
      document.querySelector('.cw-floating-toggle').click();await wait(()=>vm.floating.active.value);await settle();
      const current=documentPictureInPicture.window;
      await vm.selectSymbol('binance:spot:ETHUSDT');await wait(()=>readCaption().text==='ETH/USDT · 15 min');
      const caption=readCaption().text,title=current.document.title;
      document.querySelector('.cw-floating-toggle').click();await wait(()=>!vm.floating.active.value);await settle();
      return {closed:current.closed&&surface.ownerDocument===document,caption,title};
    `)
    assert.deepEqual(buttonReturned,{closed:true,caption:'ETH/USDT · 15 min',title:'ETH/USDT · 15 min · OpenTrading'})
    const closed = await gesture(page, `
      document.querySelector('.cw-floating-toggle').click();await wait(()=>vm.floating.active.value);const last=documentPictureInPicture.window;
      app.unmount();await settle();return {unmounted:last.closed,errors};
    `)
    assert.deepEqual(closed,{unmounted:true,errors:[]})
  } finally { await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close() }
})

test('the mini window mirrors chart presentation, indicators, drawings and timezone changes', options, async () => {
  session ??= await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    await page.evaluate(`
      chart.addNativeIndicator('ema',{inputs:{length:20}});await settle();
      chart.renderer.set({gridlines:false,indicatorValues:false,currentPriceLine:false});
    `)
    await gesture(page, `document.querySelector('.cw-floating-toggle').click();await wait(()=>vm.floating.active.value);
      await wait(()=>previewRenderer()?.latestPrice>0);await settle();`)
    const result = await page.evaluate(`
      const mismatches=[],same=(name,main,mini)=>{if(JSON.stringify(main)!==JSON.stringify(mini))mismatches.push({name,main,mini})};
      const mini=()=>previewRenderer().boundChart;
      const read=feature=>same(feature,chart.renderer.get(feature),mini().renderer.get(feature));
      for(const feature of ['gridlines','indicatorValues','currentPriceLine'])read(feature);
      for(const [feature,value] of [
        ['logScale',true],['scaleMode','percent'],['scaleMode','indexed'],['scaleMode','price'],['logScale',false],
        ['gridlines',true],['axisLabels',false],['priceLabel',false],['countdown',false],['currentPriceLine',true],
        ['candleVisible',false],['scalePriceOnly',false],['indicatorTitles',false],['indicatorValues',true],
        ['upColor','#aabbcc'],['downColor','#bb3344'],['priceStyle','line']
      ]){chart.renderer.set(feature,value);await settle();read(feature)}
      workspace.setTimezone('Etc/UTC');await settle();read('timezone');
      chart.renderer.applyConfig({layout:{background:'#141921',textColor:'#d0d4da'},crosshair:{width:2},candles:{wickUpColor:'#aabbcc'}});
      await settle();
      for(const section of ['layout','crosshair','candles','priceScale'])same(section,renderer.getConfig()[section],previewRenderer().getConfig()[section]);
      chart.indicators()[0].setInput('length',35);await settle();
      const indicators=view=>view.indicators().map(handle=>({title:handle.title,inputs:handle.inputValues(),props:handle.propValues(),visible:handle.visible}));
      await wait(()=>mini().indicators().some(handle=>handle.inputValues().length===35));
      same('indicator inputs',indicators(chart),indicators(mini()));
      chart.indicators()[0].setVisible(false);await settle();same('indicator visibility',indicators(chart),indicators(mini()));
      chart.indicators()[0].setVisible(true);chart.addNativeIndicator('rsi',{inputs:{length:14}});await settle();
      await wait(()=>mini().indicators().length===chart.indicators().length);
      same('indicator add',indicators(chart),indicators(mini()));
      chart.indicators()[1].remove();await settle();same('indicator remove',indicators(chart),indicators(mini()));
      const bars=renderer.priceBars,id=chart.drawings.add('box',{anchors:[{time:bars.at(-20).time,price:102},{time:bars.at(-10).time,price:108}]}).id;
      await settle();same('drawing add',chart.drawings.toJSON(),mini().drawings.toJSON());
      chart.drawings.update(id,{locked:true});await settle();same('drawing edit',chart.drawings.toJSON(),mini().drawings.toJSON());
      const {drawingDisplay}=await import('/src/modules/chartWorkspace/drawingDisplay.ts');
      drawingDisplay(chart).apply({hidden:true,locked:true});await settle();
      same('hide drawings',drawingDisplay(chart).hidden,drawingDisplay(mini()).hidden);
      same('lock drawings',drawingDisplay(chart).locked,drawingDisplay(mini()).locked);
      drawingDisplay(chart).apply({hidden:false,locked:false});await settle();
      same('show drawings',drawingDisplay(chart).hidden,drawingDisplay(mini()).hidden);
      chart.drawings.remove(id);await settle();same('drawing remove',chart.drawings.toJSON(),mini().drawings.toJSON());
      return {mismatches,errors};
    `)
    assert.deepEqual(result,{mismatches:[],errors:[]})
  } finally { await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close() }
})

test('the mini window follows study panes and the active chart', options, async () => {
  session ??= await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    await page.evaluate(`chart.addNativeIndicator('rsi',{inputs:{length:14}});chart.addNativeIndicator('macd');await settle();`)
    await gesture(page, `document.querySelector('.cw-floating-toggle').click();await wait(()=>vm.floating.active.value);
      await wait(()=>previewRenderer()?.latestPrice>0);await settle();`)
    const result = await page.evaluate(`
      const mismatches=[],same=(name,main,mini)=>{if(JSON.stringify(main)!==JSON.stringify(mini))mismatches.push({name,main,mini})};
      const mini=()=>previewRenderer().boundChart,panes=view=>view.panes.list().map(pane=>({kind:pane.kind,collapsed:pane.collapsed,maximized:pane.maximized,
        indicators:pane.indicators.map(({title,ownScale})=>({title,ownScale}))}));
      const read=name=>same(name,panes(chart),panes(mini()));read('initial panes');
      const rsi=chart.indicators().find(handle=>handle.nativeType==='rsi'),macd=chart.indicators().find(handle=>handle.nativeType==='macd');
      const paneOf=id=>chart.panes.list().find(pane=>pane.indicators.some(indicator=>indicator.id===id)).id;
      for(const pane of chart.panes.list())renderer.ensurePane({...pane,heightWeight:pane.kind==='price'?4:paneOf(macd.id)===pane.id?2:1});
      await settle();
      const ratios=view=>{const panes=view.renderer.get('paneScales'),total=panes.reduce((sum,pane)=>sum+pane.height,0);return panes.map(pane=>pane.height/total)};
      same('pane heights',true,ratios(chart).every((value,index)=>Math.abs(value-ratios(mini())[index])<.005));
      chart.panes.collapse(paneOf(rsi.id),true);await settle();read('collapse pane');
      chart.panes.collapse(paneOf(rsi.id),false);chart.panes.maximize(paneOf(macd.id));await settle();read('maximize pane');
      chart.panes.maximize(null);chart.panes.move(paneOf(macd.id),'up');await settle();read('pane order');
      for(const [feature,value] of [['invertScale',true],['logScale',true],['scaleMode','percent'],['autoScale',false]]){
        chart.renderer.set(feature,{pane:paneOf(macd.id),...(feature==='scaleMode'?{mode:value}:{value})});await settle();
        const scales=view=>view.renderer.get('paneScales').filter(pane=>pane.kind==='study').map(({mode,log,invert,auto})=>({mode,log,invert,auto}));
        same('study '+feature,scales(chart),scales(mini()));
      }
      rsi.moveTo({pane:'price',ownScale:true});await settle();read('merge indicator');
      await vm.setLayout('2h');await settle();
      const other=workspace.cells().find(cell=>cell.id!==workspace.active.id);workspace.setActiveCell(other.id);
      await vm.selectSymbol('binance:spot:ETHUSDT');await vm.setPeriod('15');
      await wait(()=>readCaption().text==='ETH/USDT · 15 分钟'&&previewRenderer()?.latestPrice>0);await settle();
      same('active symbol',workspace.active.chart.market.symbol,mini().market.symbol);
      same('active timeframe',workspace.active.chart.market.timeframe,mini().market.timeframe);
      const active=previewRenderer(),inactive=workspace.cells().find(cell=>cell.id!==workspace.active.id).chart;
      inactive.renderer.set('invertScale',true);await settle();
      same('inactive chart does not control mini',false,mini().renderer.get('invertScale'));
      workspace.active.chart.renderer.set('invertScale',true);await settle();same('new active chart inversion',true,mini().renderer.get('invertScale'));
      same('appearance edit keeps chart',true,active===previewRenderer());return {mismatches,errors};
    `)
    assert.deepEqual(result,{mismatches:[],errors:[]})
  } finally { await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close() }
})

test('the mini window uses the same transformed bars, Pine code and chart overlays', options, async () => {
  session ??= await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  try {
    await page.viewport(1440,900);await page.evaluate(prepare)
    await page.evaluate(`
      workspace.active.setPriceStyle('heikinashi');await settle();
      window.pineSource='//@version=5\\nindicator("Mini sync",overlay=false)\\nlength=input.int(7,"Length")\\nplot(ta.sma(close,length))'.replaceAll('\\\\n','\\n');
      window.pine=chart.addIndicator(pineSource,{id:'mini-sync-pine',language:'pine'});
      await wait(()=>chart.inspect().indicators.some(handle=>handle.id===pine.id&&Object.values(handle.series).some(count=>count>0)));
      await settle();
    `)
    await gesture(page, `document.querySelector('.cw-floating-toggle').click();await wait(()=>vm.floating.active.value);
      await wait(()=>previewRenderer()?.latestPrice>0);await settle();`)
    const result = await page.evaluate(`
      const mismatches=[],same=(name,main,mini)=>{if(JSON.stringify(main)!==JSON.stringify(mini))mismatches.push({name,main,mini})};
      const mini=()=>previewRenderer().boundChart,tail=view=>view.barsSnapshot.slice(-5).map(({time,open,high,low,close})=>({time,open,high,low,close}));
      same('Heikin Ashi bars',tail(renderer),tail(previewRenderer()));
      await wait(()=>mini().indicators().some(handle=>handle.id===pine.id&&handle.inputs.length));
      pine.setInput(pine.inputs[0].key,12);await wait(()=>mini().indicators().some(handle=>handle.id===pine.id&&Object.values(handle.inputValues()).includes(12)));
      const output=view=>view.readFeature('opentrading.exportSeries').filter(series=>series.id.startsWith(pine.id+':')).map(series=>series.points.slice(-3));
      await wait(()=>output(previewRenderer()).length>0);same('Pine output',output(renderer),output(previewRenderer()));
      const updated=pineSource.replace('ta.sma(close,length)','ta.sma(close,length)*2');pine.updateCode(updated);
      await wait(()=>pine.source===updated&&mini().indicators().find(handle=>handle.id===pine.id)?.source===updated);
      await wait(()=>output(previewRenderer()).length>0);same('updated Pine output',output(renderer),output(previewRenderer()));
      same('Pine code',updated,mini().indicators().find(handle=>handle.id===pine.id)?.source);
      renderer.setPriceAlerts([{id:'mini-alert',price:105,label:'105'}]);
      renderer.setReplayOrders({lines:[{target:'entry',price:104,label:'Limit',color:'#3b82f6',draggable:false}],markers:[]});await settle();
      same('price alerts',renderer.priceAlerts.alerts,previewRenderer().priceAlerts.alerts);
      same('order lines',renderer.replayOrders.lines,previewRenderer().replayOrders.lines);
      const {chartTheme}=await import('/src/modules/chartWorkspace/chartPresentation.ts');chart.setTheme(chartTheme('light'));await settle();
      same('chart theme',renderer.getConfig().layout,previewRenderer().getConfig().layout);return {mismatches,errors};
    `)
    assert.deepEqual(result,{mismatches:[],errors:[]})
  } finally { await page.evaluate('window.app?.unmount()').catch(()=>{});await page.close() }
})

test('unavailable, rejected and cancelled requests leave the chart in its original document', options, async () => {
  session ??= await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  try {
    const result = await page.evaluate(`
      const {ref}=await import('/test/helpers/vuePage.ts');
      const {createChartFloatingWindow}=await import('/src/modules/chartWorkspace/floatingWindow.ts');
      const content=document.createElement('div');document.body.append(content);const failures=[];
      const deps={title:ref('Test'),mount:()=>{throw Error('A failed request must not mount a chart')},changed:()=>{},onError:e=>failures.push(e.message)};
      Object.defineProperty(window,'documentPictureInPicture',{configurable:true,value:undefined});
      const missing=createChartFloatingWindow(deps);await missing.open();
      Object.defineProperty(window,'documentPictureInPicture',{configurable:true,value:{requestWindow:()=>Promise.reject(Error('blocked'))}});
      const rejected=createChartFloatingWindow(deps);await rejected.open();
      let resolve;Object.defineProperty(window,'documentPictureInPicture',{configurable:true,value:{requestWindow:()=>new Promise(r=>resolve=r)}});
      const cancelled=createChartFloatingWindow(deps),pending=cancelled.open();cancelled.dispose();
      const abandoned={closed:false,close(){this.closed=true}};resolve(abandoned);await pending;
      return {supported:missing.supported,failures,untouched:content.parentNode===document.body,
        rejected:rejected.active.value,cancelled:cancelled.active.value,opening:cancelled.opening.value,closed:abandoned.closed};
    `)
    assert.deepEqual(result,{supported:false,failures:['blocked'],untouched:true,rejected:false,cancelled:false,opening:false,closed:true})
  } finally { await page.close() }
})
