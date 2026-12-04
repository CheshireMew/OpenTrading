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
  chartApi.symbols=async()=>[info];chartApi.documents=async()=>[];chartApi.quotes=async()=>[];
  chartApi.save=async(kind,id,body)=>({id,name:body.name,version:1,data:body.data,updated_at:Date.now()});
  chartApi.bars=async q=>{const step={'15m':900000,'1h':3600000,'1d':86400000}[q.timeframe],end=Math.floor(Number(q.end??Date.now())/step)*step;
    return {symbol:info,timeframe:q.timeframe,source:'fixture',bars:Array.from({length:1000},(_,i)=>({time:end-(1000-i)*step,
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
        styles:pip.document.querySelectorAll('style,link[rel=stylesheet]').length,title:pip.document.title,focus:readFocus(),errors};
    `)
    assert.equal(opened.same,true);assert.equal(opened.visible,true);assert.equal(opened.placeholder,false);assert.equal(opened.dark,true)
    assert.equal(opened.mainChrome,true);assert.equal(opened.independent,true);assert.equal(opened.price,opened.mainPrice)
    assert.deepEqual(opened.mainBounds,opened.expectedBounds)
    assert.ok(opened.styles>0);assert.match(opened.title,/BTC\/USDT/);assert.deepEqual(opened.errors,[])
    assert.deepEqual(opened.focus,{chrome:[],bounds:[0,0,0,0]})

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
        light:pip.document.documentElement.classList.contains('light'),focus:readFocus(),size:previewRenderer().cursorSurface.canvas.getBoundingClientRect().width,errors};
    `)
    assert.equal(background.same,true);assert.equal(background.connected,true);assert.equal(background.price,111)
    assert.equal(background.miniPrice,111)
    assert.equal(background.drawings,true);assert.equal(background.indicators,true);assert.equal(background.light,true)
    assert.deepEqual(background.focus,{chrome:[],bounds:[0,0,0,0]});assert.ok(background.size>200);assert.deepEqual(background.errors,[])

    const period = await page.evaluate(`
      await vm.setPeriod('15');
      const step=view=>{const bars=view?.barsSnapshot;return bars?.length>1?bars.at(-1).time-bars.at(-2).time:0};
      await wait(()=>step(renderer)===900000&&step(previewRenderer())===900000);
      const sub=messages.findLast(m=>m.type==='subscribe'&&m.timeframe==='15m'),last=renderer.barsSnapshot.at(-1);
      sockets[0].onmessage({data:JSON.stringify({type:'bar',symbol:sub.symbol,timeframe:sub.timeframe,generation:sub.generation,sequence:1,
        live:true,observed_at:Date.now(),bar:{...last,close:113,high:115}})});
      await wait(()=>renderer.latestPrice===113&&previewRenderer().latestPrice===113);
      return {main:step(renderer),mini:step(previewRenderer()),mainPrice:renderer.latestPrice,miniPrice:previewRenderer().latestPrice,errors};
    `)
    assert.deepEqual(period,{main:900000,mini:900000,mainPrice:113,miniPrice:113,errors:[]})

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
      document.querySelector('.cw-floating-toggle').click();await wait(()=>!vm.floating.active.value);await settle();
      return current.closed&&surface.ownerDocument===document;
    `)
    assert.equal(buttonReturned,true)
    const closed = await gesture(page, `
      document.querySelector('.cw-floating-toggle').click();await wait(()=>vm.floating.active.value);const last=documentPictureInPicture.window;
      app.unmount();await settle();return {unmounted:last.closed,errors};
    `)
    assert.deepEqual(closed,{unmounted:true,errors:[]})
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
