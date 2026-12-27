import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'
import { writeFile } from 'node:fs/promises'

let session
const options = { timeout: 45000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER }
after(async () => { await session?.close() })
const prepare = `
  const {createBrowserResearchApi,evaluateBrowserAlerts}=await import('/src/modules/research/browserResearch.ts');
  const api=createBrowserResearchApi({});
  const db=await import('/src/modules/personal/browserDatabase.ts');
  const count=async kind=>db.personalTransaction(['research-'+kind],'readonly',tx=>db.idbValue(tx.objectStore('research-'+kind).count()));
  const rule=(configuration={})=>({symbol:'BTC/USDT',name:'BTC price',metric:'price',operator:'crosses',threshold:100,
    enabled:true,cooldownMinutes:1,notificationChannels:['in_app','sound'],configuration:{chartSymbolId:'binance:spot:BTCUSDT',initialPrice:90,once:true,...configuration}});
  const quotes=(age=0)=>Promise.resolve(new Response(JSON.stringify([{id:'binance:spot:BTCUSDT',price:105,updated_at:Date.now()-age}])));
  const waitFor=async predicate=>{const end=performance.now()+3000;while(!predicate()){if(performance.now()>end)throw new Error('Pending quote did not start');await new Promise(resolve=>setTimeout(resolve,0))}};
  window.fetch=()=>quotes();
`
async function run(body) {
  session ??= await browserSession()
  const page=await session.page(await session.context())
  try { return await page.evaluate(prepare+body) } finally {await page.close()}
}

const liveMonitor = `
  const sockets=[],NativeSocket=window.WebSocket;
  class Socket {
    static OPEN=1;readyState=0;sent=[];
    constructor(url,...args){if(!String(url).includes('/chart-workspace/stream'))return new NativeSocket(url,...args);sockets.push(this);queueMicrotask(()=>{this.readyState=1;this.onopen?.()})}
    send(value){this.sent.push(JSON.parse(value))}close(){this.readyState=3}
  }
  window.WebSocket=Socket;
  const {createApp,h}=await import('/test/helpers/vuePage.ts');
  const {useDesktopAlertNotifications}=await import('/src/modules/research/useDesktopAlertNotifications.ts');
  const delivered=[],notifications=[],tones=[];let resumes=0,requests=0;
  window.addEventListener('opentrading:alert-triggered',event=>delivered.push(event.detail));
  window.Notification=class {static permission='granted';constructor(title,options){notifications.push({title,...options})}};
  window.AudioContext=class {
    state='suspended';currentTime=0;destination={};
    async resume(){resumes++;this.state='running'}
    createOscillator(){return {frequency:{value:0},connect(){},start(){tones.push(1)},stop(){},disconnect(){}}}
    createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){},disconnect(){}}}
  };
  // No periodic callback is allowed to rescue these live-delivery tests.
  const interval=window.setInterval;
  window.setInterval=(callback,delay,...args)=>delay===3000?0:interval(callback,delay,...args);
  window.fetch=()=>{requests++;return new Promise(()=>{})};
  const app=createApp({setup(){useDesktopAlertNotifications();return()=>h('div')}});app.mount('#app');
  const activeSubscription=(symbol='binance:spot:BTCUSDT')=>sockets.at(-1)?.sent.findLast(row=>row.symbol===symbol&&row.type==='subscribe');
  const emit=(close,extra={})=>{
    const symbol=extra.symbol??'binance:spot:BTCUSDT',subscription=activeSubscription(symbol),socket=sockets.at(-1);
    if(!subscription)throw Error('Missing alert subscription');
    socket.sequence=(socket.sequence??0)+1;
    socket.onmessage({data:JSON.stringify({type:'bar',symbol,timeframe:subscription.timeframe,generation:subscription.generation,
      sequence:socket.sequence,live:true,observed_at:Date.now(),...extra,
      bar:{time:Math.floor(Date.now()/60000)*60000,open:90,high:Math.max(90,close),low:Math.min(90,close),close,volume:1,...extra.bar}})});
  };
  const events=async()=> (await api.listEvents()).items;
  const waitAsync=async check=>{const deadline=performance.now()+4000;while(!await check()){if(performance.now()>deadline)throw Error('Live alert did not settle');await new Promise(resolve=>setTimeout(resolve,5))}};
  const ready=async()=>{await waitFor(()=>activeSubscription())};
  const stop=()=>{app.unmount();window.setInterval=interval};
`

test('a hidden page rings once for a fast round trip while its quote request is hung', options, async () => {
  const result=await run(`
    await api.createAlert({...rule(),notificationChannels:['in_app','sound','windows']});
    ${liveMonitor}
    try {
      await ready();await waitFor(()=>requests>0);window.dispatchEvent(new Event('pointerdown'));
      Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'});
      document.dispatchEvent(new Event('visibilitychange'));
      const time=Date.now()+20;
      emit(105,{observed_at:time});emit(95,{observed_at:time+1});
      await waitAsync(()=>delivered.length===1);
      return {delivered:delivered.length,tones:tones.length,notifications:notifications.length,resumes,
        stored:await count('alerts'),events:(await events()).length,hidden:document.hidden||document.visibilityState==='hidden',requests};
    } finally {stop()}
  `)
  assert.deepEqual(result,{delivered:1,tones:3,notifications:1,resumes:1,stored:0,events:1,hidden:true,requests:1})
})

test('a rule placed at the current price triggers when the next price leaves the line', options, async () => {
  const result=await run(`
    await api.createAlert(rule({initialPrice:100}));
    ${liveMonitor}
    try {await ready();emit(101,{observed_at:Date.now()+20});await waitAsync(()=>delivered.length===1);
      return {events:(await events()).length,value:delivered[0].payload.value};
    } finally {stop()}
  `)
  assert.deepEqual(result,{events:1,value:101})
})

test('only a newly formed wick can trigger an out-and-back move after a rule is armed', options, async () => {
  const result=await run(`
    await api.createAlert(rule());
    ${liveMonitor}
    try {
      await ready();const time=Date.now()+20;
      emit(95,{observed_at:time,bar:{high:99,low:89}});
      await waitAsync(async()=> (await api.getWorkbench()).alerts[0]?.lastValue===95);
      // This next high formed after the baseline; its close already came back.
      emit(95,{observed_at:time+1,bar:{high:105,low:89}});
      await waitAsync(()=>delivered.length===1);return {events:(await events()).length,value:delivered[0].payload.value};
    } finally {stop()}
  `)
  assert.deepEqual(result,{events:1,value:105})
  assert.deepEqual(await run(`
    await api.createAlert(rule());
    ${liveMonitor}
    try {
      await ready();const time=Date.now()+20;
      emit(95,{observed_at:time,bar:{time:time-60000,high:130,low:89}});
      emit(95,{observed_at:time+1,bar:{time:time-60000,high:130,low:89}});
      await waitAsync(async()=> (await api.getWorkbench()).alerts[0]?.lastObservedAt===time+1);
      return {events:(await events()).length,active:await count('alerts')};
    } finally {stop()}
  `),{events:0,active:1})
})

test('repeated live crossings advance the baseline during cooldown and reject out-of-order prices', options, async () => {
  const result=await run(`
    const alert=await api.createAlert(rule({once:false}));
    ${liveMonitor}
    try {
      await ready();let clock=Date.now()+20;Date.now=()=>clock;
      emit(105);clock+=1000;emit(95);clock+=1000;emit(105);
      clock+=59000;emit(95);clock+=1000;emit(105);emit(90,{observed_at:clock-61000});
      await waitAsync(async()=> (await api.getWorkbench()).alerts[0]?.lastObservedAt===clock);
      const row=(await api.getWorkbench()).alerts[0];
      return {events:(await events()).length,enabled:row.enabled,lastValue:row.lastValue};
    } finally {stop()}
  `)
  assert.deepEqual(result,{events:2,enabled:true,lastValue:105})
})

test('paused, edited, deleted and other-venue alerts cannot be triggered by a stale live subscription', options, async () => {
  const result=await run(`
    let alert=await api.createAlert(rule());
    ${liveMonitor}
    try {
      await ready();let time=Date.now()+20;
      alert=await api.updateAlert(alert.id,{...rule(),threshold:200,expectedVersion:alert.version});
      emit(110,{observed_at:time++});
      alert=await api.updateAlert(alert.id,{...rule(),enabled:false,expectedVersion:alert.version});
      emit(105,{observed_at:time++});
      await api.deleteAlert(alert.id,alert.version);
      emit(105,{observed_at:time++});
      const other=await api.createAlert(rule({chartSymbolId:'binance:usdm:BTCUSDT'}));
      await waitFor(()=>activeSubscription('binance:usdm:BTCUSDT'));
      emit(105,{observed_at:time++});
      await navigator.locks.request('opentrading:alert-delivery',()=>{});
      return {events:(await events()).length,remaining:(await api.getWorkbench()).alerts.map(row=>row.id),other:other.id};
    } finally {stop()}
  `)
  assert.equal(result.events,0)
  assert.deepEqual(result.remaining,[result.other])
})

test('live alerts reconnect and ignore historical and stale observations before the next crossing', options, async () => {
  assert.deepEqual(await run(`
    await api.createAlert(rule());
    ${liveMonitor}
    try {
      await ready();let time=Date.now()+20;
      emit(105,{live:false,observed_at:time++});
      emit(105,{observed_at:time-3600000});
      emit(95,{observed_at:time++});
      await waitAsync(async()=> (await api.getWorkbench()).alerts[0]?.lastValue===95);
      sockets[0].readyState=3;sockets[0].onclose();
      await waitFor(()=>sockets.length===2&&sockets[1].sent.some(row=>row.type==='subscribe'));
      time=Date.now()+20;
      emit(105,{live:false,observed_at:time++});emit(105,{observed_at:time++});
      await waitAsync(()=>delivered.length===1);return {events:(await events()).length,sockets:sockets.length};
    } finally {stop()}
  `),{events:1,sockets:2})
})

test('the actual chart keeps receiving candles while hidden and on another cached page', options, async () => {
  const result=await run(`
    await api.createAlert({...rule(),threshold:99999});
    ${liveMonitor}
    const {createRouter,createMemoryHistory,KeepAlive}=await import('/test/helpers/vuePage.ts');
    const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
    const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
    const View=(await import('/src/views/ChartWorkspace.vue')).default;
    const i18n=(await import('/src/i18n/index.ts')).default;
    const info={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',currency:'USDT',
      timezone:'Etc/UTC',session:'24x7',timeframes:['1m','1h'],metadata:{mintick:.01}};
    chartApi.symbols=async()=>[info];chartApi.documents=async()=>[];chartApi.quotes=async()=>[{id:info.id,price:95,updated_at:Date.now()}];
    chartApi.bars=async query=>{
      const step=query.timeframe==='1m'?60000:3600000,end=Math.floor((query.end??Date.now())/step)*step;
      const start=query.start??end-(Number(query.limit??200)-1)*step;
      return {symbol:info,bars:Array.from({length:Math.max(0,Math.min(Number(query.limit??200),Math.floor((end-start)/step)+1))},(_,i)=>{
        const time=start+i*step;return {time,closeTime:time+step,open:90,high:99,low:89,close:95,volume:1,closed:time+step<=Date.now()};
      })};
    };
    const Other={render:()=>h('p','Other page')},router=createRouter({history:createMemoryHistory(),routes:[
      {path:'/',name:'Dashboard',component:View},{path:'/other',name:'Other',component:Other}]});
    await router.push('/');await router.isReady();await import('/src/style.css');
    const host=document.createElement('div');host.style.cssText='height:800px;width:1200px';document.body.append(host);
    let view;const errors=[];
    const chartApp=createApp({setup(){return()=>h(KeepAlive,null,{default:()=>router.currentRoute.value.path==='/'?h(View,{ref:vm=>{if(vm)view=vm}}):h(Other)})}}).use(i18n).use(router);
    chartApp.config.errorHandler=error=>errors.push(String(error));chartApp.mount(host);
    try {
      await ready();await waitAsync(()=>view?.$.setupState.workspace);
      const workspace=view.$.setupState.workspace,cell=workspace.active;await cell.chart.ready();await cell.chart.historyComplete();
      const renderer=WorkspaceRenderer.forHost(cell.host);
      await waitAsync(()=>sockets[0].sent.some(row=>row.type==='subscribe'&&row.timeframe==='1h'));
      const publish=price=>{
        const socket=sockets[0],sub=socket.sent.findLast(row=>row.type==='subscribe'&&row.timeframe==='1h');
        socket.sequence=(socket.sequence??0)+1;const time=Math.floor(Date.now()/3600000)*3600000;
        socket.onmessage({data:JSON.stringify({type:'bar',symbol:info.id,timeframe:'1h',generation:sub.generation,sequence:socket.sequence,
          live:true,observed_at:Date.now()+20,bar:{time,closeTime:time+3600000,open:90,high:price,low:89,close:price,volume:1,closed:false}})});
      };
      Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'});
      Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});
      document.dispatchEvent(new Event('visibilitychange'));publish(106);await waitAsync(()=>renderer.latestPrice===106);
      const hidden=renderer.latestPrice;
      await router.push('/other');publish(107);await waitAsync(()=>renderer.latestPrice===107);
      const elsewhere=renderer.latestPrice;
      await router.push('/');Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'});
      Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});document.dispatchEvent(new Event('visibilitychange'));
      await waitAsync(()=>view.$.setupState.workspace===workspace&&renderer.latestPrice===107);
      return {hidden,elsewhere,returned:renderer.latestPrice,unsubscribed:sockets[0].sent.some(row=>row.type==='unsubscribe'&&row.timeframe==='1h'),errors};
    } finally {chartApp.unmount();stop()}
  `)
  assert.deepEqual(result,{hidden:106,elsewhere:107,returned:107,unsubscribed:false,errors:[]})
})

test('two open tabs commit and ring a shared crossing only once', options, async () => {
  session ??= await browserSession()
  const context=await session.context(),first=await session.page(context),second=await session.page(context)
  try {
    for (const [index,page] of [first,second].entries()) await page.evaluate(prepare+`
      ${index===0?'await api.createAlert(rule());':''}
      ${liveMonitor}
      await ready();window.dispatchEvent(new Event('pointerdown'));
      window.monitor={emit,delivered,tones,events,stop};
    `)
    const time=await first.evaluate('return Date.now()+20')
    await Promise.all([first,second].map(page=>page.evaluate('monitor.emit(105,{observed_at:input})',time)))
    let delivered=0,tones=0
    const deadline=Date.now()+4000
    do {
      const states=await Promise.all([first,second].map(page=>page.evaluate('return {delivered:monitor.delivered.length,tones:monitor.tones.length}')))
      delivered=states.reduce((sum,state)=>sum+state.delivered,0);tones=states.reduce((sum,state)=>sum+state.tones,0)
      if (delivered) break
      await new Promise(resolve=>setTimeout(resolve,20))
    } while (Date.now()<deadline)
    assert.equal(delivered,1);assert.equal(tones,3)
    assert.equal(await first.evaluate('return (await monitor.events()).length'),1)
  } finally {
    for (const page of [first,second]) {await page.evaluate('window.monitor?.stop()').catch(()=>{});await page.close()}
  }
})

test('a late HTTP quote cannot overwrite a newer live crossing baseline', options, async () => {
  assert.deepEqual(await run(`
    const alert=await api.createAlert({...rule({once:false}),cooldownMinutes:0});
    const {evaluateBrowserPriceAlerts}=await import('/src/modules/research/browserResearch.ts');
    let respond;window.fetch=()=>new Promise(resolve=>{respond=resolve});
    const polling=evaluateBrowserAlerts();await waitFor(()=>respond);
    const time=Date.now()+20,snapshots=[alert];
    const live=(price,observed_at)=>({type:'bar',symbol:'binance:spot:BTCUSDT',timeframe:'1m',live:true,observed_at,
      bar:{time:time-60000,open:price,high:price,low:price,close:price,volume:1}});
    await evaluateBrowserPriceAlerts(live(105,time+1),snapshots);
    respond(new Response(JSON.stringify([{id:'binance:spot:BTCUSDT',price:95,updated_at:time}])));await polling;
    const afterPoll=(await api.getWorkbench()).alerts[0].lastValue;
    await evaluateBrowserPriceAlerts(live(95,time+2),snapshots);
    return {afterPoll,events:(await api.listEvents()).items.length,lastValue:(await api.getWorkbench()).alerts[0].lastValue};
  `),{afterPoll:105,events:2,lastValue:95})
})

test('delayed index source time stays separate from notification time and legacy evaluation timestamps', options, async () => {
  assert.deepEqual(await run(`
    const baseline=Date.now()-15*60000,id='index:index:SPX';
    const alert=await api.createAlert(rule({chartSymbolId:id,initialObservedAt:baseline}));
    const {researchTransaction,researchPut}=await import('/src/modules/personal/browserResearchStore.ts');
    // Older saved rules used wall time for evaluations; it is not a source cursor.
    alert.lastEvaluatedAt=new Date().toISOString();await researchTransaction('readwrite',tx=>researchPut(tx,'alerts',alert));
    const {evaluateBrowserPriceAlerts}=await import('/src/modules/research/browserResearch.ts');
    const bar={time:baseline,open:90,high:105,low:89,close:105,volume:0};
    const history=await evaluateBrowserPriceAlerts({type:'bar',symbol:id,timeframe:'1m',live:false,observed_at:baseline-60000,bar},[alert]);
    const triggered=await evaluateBrowserPriceAlerts({type:'bar',symbol:id,timeframe:'1m',live:false,observed_at:baseline+60000,bar},[alert]);
    return {history,triggered,events:(await api.listEvents()).items.length,stored:await count('alerts')};
  `),{history:0,triggered:1,events:1,stored:0})
})

test('a Binance preview price alert follows its contract after switching markets and leaving the page', options, async () => {
  const result = await run(`
    ${liveMonitor}
    const {createRouter,createMemoryHistory,KeepAlive,ref}=await import('/test/helpers/vuePage.ts');
    const {chartApi}=await import('/test/helpers/chartApi.ts');
    const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
    const Dialog=(await import('/src/components/market/BinanceSymbolChartDialog.vue')).default;
    const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
    await import('/src/style.css');
    const market=ref('usdm'),symbol='binance:usdm:BTCUSDT';
    chartApi.quotes=async ids=>[{id:ids[0],price:90,updated_at:Date.now()}];
    chartApi.bars=async q=>{
      const end=Math.floor(q.end/300000)*300000;
      return {symbol:{id:q.symbol,symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:q.symbol.split(':')[1],
        currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:['5m'],metadata:{mintick:.01}},timeframe:q.timeframe,
        bars:Array.from({length:q.limit},(_,i)=>{const time=end-(q.limit-1-i)*300000;
          return {time,closeTime:time+300000,open:98,high:110,low:90,close:100,volume:1,closed:time<end}})};
    };
    const Preview={render:()=>h(Dialog,{open:true,market:market.value,symbol:'BTCUSDT',marketLabel:market.value,title:'BTC/USDT'})};
    const Other={render:()=>h('p','Other page')},router=createRouter({history:createMemoryHistory(),routes:[
      {path:'/',name:'Dashboard',component:Other},{path:'/market',component:Preview}]});
    await router.push('/market');await router.isReady();
    const host=document.createElement('div');document.body.append(host);
    const chartApp=createApp({render:()=>h(KeepAlive,null,{default:()=>router.currentRoute.value.path==='/market'?h(Preview):h(Other)})}).use(i18n).use(router);
    const errors=[];chartApp.config.errorHandler=error=>errors.push(String(error));chartApp.mount(host);
    try {
      const preview=()=>host.querySelector('.market-chart')?.__vueParentComponent.exposed;
      await waitAsync(()=>preview()?.isReady());
      const renderer=WorkspaceRenderer.forHost(preview().workspace.value.active.host);
      const canvas=renderer.cursorSurface.canvas,rect=canvas.getBoundingClientRect();
      const x=rect.left+rect.width*.4,y=rect.top+rect.height*.35;
      await waitAsync(()=>renderer.priceAtClient(x,y)>0);
      const rightClick=()=>canvas.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:x,clientY:y}));
      const action=id=>host.querySelector('.vela-menu[data-state="open"] [data-vei-id*="'+id+'"]');
      rightClick();await waitAsync(()=>action('opentrading-price-alert-'));
      const add=action('opentrading-price-alert-'),label=add.textContent;
      add.click();
      const line=()=>host.querySelector('[data-price-alert-id]');
      await waitAsync(()=>line()&&activeSubscription(symbol)?.timeframe==='1m');
      const [saved]=(await api.getWorkbench()).alerts;
      rightClick();await waitAsync(()=>action('-edit'));
      const canDelete=!!action('-delete');
      action('-edit').click();await waitAsync(()=>document.querySelector('.price-alert-dialog input[type=number]'));
      const editPrice=Number(document.querySelector('.price-alert-dialog input[type=number]').value);
      document.querySelector('.price-alert-dialog header button').click();
      market.value='spot';
      await waitAsync(()=>preview().isReady()&&preview().chart.value.market.symbol.includes(':spot:')&&!line());
      await router.push('/');await waitAsync(()=>!preview());
      emit(130,{symbol,observed_at:Date.now()+20});
      await waitAsync(()=>delivered.length===1);
      return {market:saved.configuration.chartSymbolId,price:label.includes(String(saved.threshold)),edited:editPrice===saved.threshold,
        canDelete,delivered:delivered[0].entityId===saved.id,notifications:notifications.length,remaining:await count('alerts'),errors};
    } finally {chartApp.unmount();stop()}
  `)
  assert.deepEqual(result,{market:'binance:usdm:BTCUSDT',price:true,edited:true,canDelete:true,delivered:true,notifications:1,remaining:0,errors:[]})
})

test('chart alerts add directly and reuse settings saved through the alert dialog', options, async () => {
  session ??= await browserSession()
  const context = await session.context(), page = await session.page(context)
  try {
    await page.viewport(1280, 860)
    const added = await page.evaluate(`
      const {VelaWorkspace}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const {createWorkspaceAlerts}=await import('/src/modules/chartWorkspace/workspaceAlerts.ts');
      const {localizeChart}=await import('/src/modules/chartWorkspace/localize.ts');
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {createApp,h,ref,shallowRef}=await import('/test/helpers/vuePage.ts');
      const Dialog=(await import('/src/components/chartWorkspace/WorkspacePriceAlerts.vue')).default;
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      await import('/src/style.css');await import('/src/views/ChartWorkspace.vue');
      const shell=document.createElement('section');shell.className='chart-workspace cw-dark';shell.style.cssText='position:fixed;inset:0;display:flex;flex-direction:column';
      const host=document.createElement('div');host.className='cw-chart';host.style.cssText='flex:1;min-height:0';shell.append(host);document.body.append(shell);
      const controls=document.createElement('div');shell.append(controls);
      const info={id:'binance:spot:BTCUSDT',name:'BTC/USDT',metadata:{mintick:.01}};
      const bars=Array.from({length:150},(_,i)=>({time:Date.UTC(2026,10,29)+i*3600000,open:98+i%5,high:110,low:90,close:100,volume:20}));
      const workspace=new VelaWorkspace(host,{symbol:'opentrading:'+info.id,timeframe:'60',data:bars,live:false,volume:false,persist:false,renderer:WorkspaceRenderer});workspace.setLayout('1');
      const current=shallowRef(),controller=createWorkspaceAlerts({workspace:current,symbols:ref([info])});current.value=workspace;
      chartApi.quotes=async()=>[{id:info.id,price:100,updated_at:Date.now()}];
      const offLocale=localizeChart(host),app=createApp({render:()=>h(Dialog,{controller})}).use(i18n);app.mount(controls);
      const chart=workspace.active.chart;await chart.ready();
      const renderer=WorkspaceRenderer.forHost(workspace.active.host);
      const settle=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const wait=async check=>{const end=performance.now()+5000;while(!check()){if(performance.now()>end)throw Error('Alert UI did not settle: '+document.body.innerText.slice(-600));await settle();}};
      await settle();
      let addedCount=0;
      const quickAdd=async()=>{
        const expected=controller.alerts.value.length+1;
        const canvas=renderer.cursorSurface.canvas,rect=canvas.getBoundingClientRect();
        canvas.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:rect.left+rect.width*.4,clientY:rect.top+rect.height*(.35+.12*addedCount++)}));
        const action=()=>document.querySelector('.vela-menu[data-state="open"] [data-vei-id*="opentrading-price-alert-"]');
        await wait(action);
        const rows=[...action().parentElement.querySelectorAll(':scope > .vela-menu-item')];
        if(rows[0]?.dataset.veiId!=='reset-view'||rows[1]?.dataset.veiId!=='invert'||rows[2]!==action())throw Error('Expected reset view, invert chart, then add alert');
        action().click();await wait(()=>!controller.saving.value&&controller.alerts.value.length===expected);await settle();
      };
      const errors=[];window.addEventListener('error',e=>errors.push(e.message));
      await quickAdd();
      const direct=!document.querySelector('.price-alert-dialog')&&controller.alerts.value.length===1&&renderer.priceAlerts.alerts.length===1;
      const original=controller.alerts.value[0];controller.show();await settle();
      document.querySelector('button[aria-label="警报设置"]').click();await wait(()=>document.querySelector('.price-alert-dialog form'));
      const form=document.querySelector('.price-alert-dialog form'),selects=form.querySelectorAll('select');
      selects[0].value='crosses_below';selects[0].dispatchEvent(new Event('change',{bubbles:true}));
      selects[1].value='false';selects[1].dispatchEvent(new Event('change',{bubbles:true}));
      for(const checkbox of form.querySelectorAll('input[type=checkbox]'))if(checkbox.checked)checkbox.click();
      await settle();
      window.alertUi={controller,quickAdd,settle,wait,errors,original,cleanup:()=>{controller.dispose();app.unmount();offLocale();workspace.destroy();shell.remove();}};
      return {direct,settingsTitle:document.querySelector('.price-alert-dialog header strong').textContent,priceInputs:form.querySelectorAll('input[type=number]').length};
    `)
    assert.deepEqual(added,{direct:true,settingsTitle:'警报设置',priceInputs:0})
    if (process.env.OPENTRADING_ALERT_SETTINGS_SCREENSHOT) await writeFile(process.env.OPENTRADING_ALERT_SETTINGS_SCREENSHOT,await page.screenshot())
    const saved = await page.evaluate(`
      const {controller:c,quickAdd,settle,original,errors}=alertUi;
      document.querySelector('.price-alert-dialog form').requestSubmit();await settle();
      const staysOnList=!!document.querySelector('.alert-list')&&!document.querySelector('.price-alert-dialog form');
      document.querySelector('.alert-header-actions button[aria-label="关闭"]').click();await settle();await quickAdd();
      const second=c.alerts.value.find(item=>item.id!==original.id);
      const result={staysOnList,direct:!document.querySelector('.price-alert-dialog'),operator:second.operator,once:second.configuration.once,
        channels:[...second.notificationChannels],originalUnchanged:original.operator==='crosses'&&original.configuration.once===true,errors};
      c.show();await settle();document.querySelectorAll('.price-alert-dialog article')[c.alerts.value.findIndex(item=>item.id===second.id)].querySelector('.alert-actions button').click();await settle();
      const editForm=document.querySelector('.price-alert-dialog form'),price=editForm.querySelector('input[type=number]');
      price.value='105';price.dispatchEvent(new Event('input',{bubbles:true}));editForm.requestSubmit();await alertUi.wait(()=>!c.saving.value);await settle();
      result.edited=c.alerts.value.find(item=>item.id===second.id).threshold;alertUi.cleanup();return result;
    `)
    assert.deepEqual(saved,{staysOnList:true,direct:true,operator:'crosses_below',once:false,channels:['in_app'],originalUnchanged:true,errors:[],edited:105})
    const reopened = await session.page(context)
    try {
      assert.deepEqual(await reopened.evaluate(`return (await import('/src/modules/chartWorkspace/priceAlertDefaults.ts')).readPriceAlertDefaults()`),
        {operator:'crosses_below',once:false,sound:false,windows:false})
    } finally { await reopened.close() }
  } finally { await page.evaluate('window.alertUi?.cleanup()').catch(()=>{}); await page.close() }
})

test('a browser one-shot alert is physically removed while its notification survives',options,async()=>{
  const result=await run(`const alert=await api.createAlert(rule());const first=await evaluateBrowserAlerts();const events=(await api.listEvents()).items;
    return {triggered:first.triggeredCount,stored:await count('alerts'),events:events.length,sameEntity:events[0].entityId===alert.id,channels:events[0].payload.notificationChannels,again:(await evaluateBrowserAlerts()).triggeredCount};`)
  assert.deepEqual(result,{triggered:1,stored:0,events:1,sameEntity:true,channels:['in_app','sound'],again:0})
})
test('an old quote stays unavailable and cannot advance an alert baseline or trigger',options,async()=>{
  assert.deepEqual(await run(`await api.createAlert(rule());window.fetch=()=>quotes(3600000);
    const evaluation=await evaluateBrowserAlerts();const saved=(await api.getWorkbench()).alerts[0];
    return {triggered:evaluation.triggeredCount,unavailable:evaluation.unavailableCount,lastValue:saved.lastValue};`),
    {triggered:0,unavailable:1,lastValue:90})
})

test('explicit repeating rules stay active and paused rules are preserved',options,async()=>{
  assert.deepEqual(await run(`const repeat=await api.createAlert(rule({once:false}));const paused=await api.createAlert({...rule(),enabled:false});await evaluateBrowserAlerts();
    const rows=(await api.getWorkbench()).alerts;return {repeat:rows.find(row=>row.id===repeat.id).enabled,paused:rows.find(row=>row.id===paused.id).enabled,pausedTrigger:rows.find(row=>row.id===paused.id).lastTriggeredAt,stored:await count('alerts')};`),
    {repeat:true,paused:false,pausedTrigger:null,stored:2})
})

test('research RSI evaluates the fresh hourly indicator without model calls and skips stale values',options,async()=>{
  const result=await run(`
    let status='fresh'
    window.fetch=async url=>{
      const params=new URL(String(url),location.origin).searchParams
      if(params.get('timeframe')!=='1h'||params.get('use_ai')!=='false')throw Error('invalid RSI request')
      return new Response(JSON.stringify({indicators:{rsi:70},status}))
    }
    await api.createAlert({...rule(),metric:'rsi',threshold:65,operator:'gt',configuration:{once:false}})
    const first=await evaluateBrowserAlerts();status='stale'
    const second=await evaluateBrowserAlerts()
    return [first.triggeredCount,second.unavailableCount]`)
  assert.deepEqual(result,[1,1])
})

test('research alerts qualify spot before requesting a price and retain perpetual identities',options,async()=>{
  const result=await run(`
    const requested=[];
    window.fetch=async url=>{
      const symbols=new URL(String(url),location.origin).searchParams.get('symbols').split(',');requested.push(...symbols);
      return new Response(JSON.stringify(Object.fromEntries(symbols.map(symbol=>[symbol,{price:symbol==='BTC/USDT:PERPETUAL'?105:symbol==='BINANCE:SPOT:BTC/USDT'?95:null}]))));
    };
    await api.createAlert({...rule(),name:'Spot',operator:'gt',configuration:{}});
    await api.createAlert({...rule(),name:'Perpetual',symbol:'BTC/USDT:PERPETUAL',operator:'gt',configuration:{}});
    const evaluated=await evaluateBrowserAlerts();const rows=(await api.getWorkbench()).alerts;
    return {requested:requested.sort(),triggered:evaluated.triggeredCount,unavailable:evaluated.unavailableCount,
      spot:rows.find(row=>row.name==='Spot').lastValue,perpetual:rows.find(row=>row.name==='Perpetual').lastValue};
  `)
  assert.deepEqual(result,{requested:['BINANCE:SPOT:BTC/USDT','BTC/USDT:PERPETUAL'],triggered:1,unavailable:0,spot:95,perpetual:105})
})
test('one failed market source leaves its alerts pending while other prices still trigger',options,async()=>{
  assert.deepEqual(await run(`
    await api.createAlert({...rule(),operator:'gt'});
    const waiting=await api.createAlert({...rule(),name:'Research',configuration:{once:false},operator:'gt'});
    window.fetch=url=>String(url).includes('/quotes?')?quotes():Promise.resolve(new Response(JSON.stringify({detail:'Unavailable'}),{status:503}));
    const evaluated=await evaluateBrowserAlerts(),rows=(await api.getWorkbench()).alerts;
    return {triggered:evaluated.triggeredCount,evaluated:evaluated.evaluatedCount,unavailable:evaluated.unavailableCount,
      pending:rows.length===1&&rows[0].id===waiting.id&&rows[0].lastValue==null};
  `),{triggered:1,evaluated:1,unavailable:1,pending:true})
})

test('reactive form and chart objects can be persisted and edited in IndexedDB',options,async()=>{
  assert.deepEqual(await run(`const {reactive}=await import('/test/helpers/vuePage.ts');const body=reactive(rule());const alert=await api.createAlert(body);
    const saved=await api.updateAlert(alert.id,reactive({...rule(),threshold:110,expectedVersion:alert.version}));return {threshold:saved.threshold,configuration:saved.configuration};`),
    {threshold:110,configuration:{chartSymbolId:'binance:spot:BTCUSDT',initialPrice:90,once:true}})
})
test('delete checks revisions, removes the stored rule, and a stale evaluation cannot recreate it',options,async()=>{
  assert.deepEqual(await run(`const alert=await api.createAlert(rule());let status;try{await api.deleteAlert(alert.id,2)}catch(error){status=error.status}
    let respond;window.fetch=()=>new Promise(resolve=>{respond=resolve});const evaluating=evaluateBrowserAlerts();await waitFor(()=>respond);
    await api.deleteAlert(alert.id,1);respond(await quotes());return {status,triggered:(await evaluating).triggeredCount,stored:await count('alerts')};`),{status:409,triggered:0,stored:0})
})
test('an edit during quote loading invalidates the older evaluation',options,async()=>{
  assert.deepEqual(await run(`const alert=await api.createAlert(rule());let respond;window.fetch=()=>new Promise(resolve=>{respond=resolve});
    const evaluating=evaluateBrowserAlerts();await waitFor(()=>respond);await api.updateAlert(alert.id,{...rule(),threshold:200,expectedVersion:1});respond(await quotes());
    return {triggered:(await evaluating).triggeredCount,threshold:(await api.getWorkbench()).alerts[0].threshold};`),{triggered:0,threshold:200})
})
test('deleting a browser research list removes its linked records and keeps other lists',options,async()=>{
  assert.deepEqual(await run(`const list=await api.createWatchlist({name:'Delete'}),other=await api.createWatchlist({name:'Keep'});
    const item=await api.createItem({watchlistId:list.id,symbol:'BTC/USDT'});await api.createNote({watchItemId:item.id,symbol:item.symbol,title:'Linked',content:'Private'});await api.createAlert({...rule(),watchItemId:item.id});
    let status;try{await api.deleteWatchlist(list.id,2)}catch(error){status=error.status}await api.deleteWatchlist(list.id,1);const saved=await api.getWorkbench();
    return {status,kept:saved.watchlists.length===1&&saved.watchlists[0].id===other.id,items:await count('items'),notes:await count('notes'),alerts:await count('alerts'),events:saved.events.every(row=>row.entityId===other.id)};`),
    {status:409,kept:true,items:0,notes:0,alerts:0,events:true})
})
test('browser item, note and screener deletion keep the parent list',options,async()=>{
  assert.deepEqual(await run(`const list=await api.createWatchlist({name:'Keep'}),item=await api.createItem({watchlistId:list.id,symbol:'BTC/USDT'});
    const note=await api.createNote({watchItemId:item.id,symbol:item.symbol,title:'Delete'});await api.deleteNote(note.id,1);const items=await count('items');await api.deleteItem(item.id,1);
    const screener=await api.createScreener({name:'Delete',filters:{}});await api.deleteScreener(screener.id,1);return {items,lists:await count('watchlists'),screeners:await count('screeners')};`),{items:1,lists:1,screeners:0})
})
test('browser research rejects duplicate identities, missing parents and invalid command fields atomically',options,async()=>{
  assert.deepEqual(await run(`const list=await api.createWatchlist({name:'Probe'}),a=await api.createItem({watchlistId:list.id,symbol:'BTC/USDT'}),b=await api.createItem({watchlistId:list.id,symbol:'ETH/USDT'});
    const statuses=[];for(const action of [()=>api.updateItem(b.id,{watchlistId:list.id,symbol:a.symbol,expectedVersion:b.version}),()=>api.createNote({symbol:a.symbol,watchItemId:'missing',title:'orphan'}),()=>api.createAlert({...rule(),operator:'between',secondaryThreshold:100}),()=>api.createItem({watchlistId:list.id,symbol:'XRP/USDT',tags:['x'.repeat(41)]})]){try{await action();statuses.push(200)}catch(error){statuses.push(error.status)}}
    return {statuses,items:await count('items'),notes:await count('notes'),alerts:await count('alerts')};`),{statuses:[409,404,422,422],items:2,notes:0,alerts:0})
})
test('cancelling a hung quote frees the cross-tab evaluation lock and allows the next poll',options,async()=>{
  assert.deepEqual(await run(`await api.createAlert(rule());let requested=false;window.fetch=(url,init)=>{requested=!!init.signal;return new Promise(()=>{})};
    const controller=new AbortController();const first=evaluateBrowserAlerts(controller.signal).then(()=>false,()=>true);await waitFor(()=>requested);controller.abort();const cancelled=await first;
    const released=await navigator.locks.request('opentrading:alert-evaluation',{ifAvailable:true},lock=>!!lock);window.fetch=()=>quotes();
    return {requested,cancelled,released,retry:(await evaluateBrowserAlerts()).triggeredCount};`),{requested:true,cancelled:true,released:true,retry:1})
})

test('the real provider repairs chart history without filling live paper orders from that history',options,async()=>{
  assert.deepEqual(await run(`
    const {ref,shallowRef}=await import('/test/helpers/vuePage.ts');
    const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
    const {OpenTradingProvider}=await import('/src/modules/chartWorkspace/provider.ts');
    const {createWorkspacePaper}=await import('/src/modules/chartWorkspace/workspacePaper.ts');
    const sockets=[];class Socket{static OPEN=1;readyState=0;sent=[];constructor(){sockets.push(this)}send(value){this.sent.push(JSON.parse(value))}close(){this.readyState=3}}window.WebSocket=Socket;
    const info={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',timeframes:['1m','1h'],metadata:{mintick:.01}};
    chartApi.quotes=async()=>[{id:info.id,price:100,updated_at:Date.now()}];const provider=new OpenTradingProvider(()=>{});provider.catalog=[info];
    let repaired=0;provider.subscribe(info.id,'1m',()=>repaired++);
    const paper=createWorkspacePaper({workspace:shallowRef({active:{}}),symbols:ref([info]),symbolId:ref(info.id),timeframe:ref('1h'),subscribe:(id,tf,cb)=>provider.subscribeQuotes(id,tf,cb)});
    await paper.place(1,'limit',95);const socket=sockets[0];socket.readyState=1;socket.onopen();const subscription=socket.sent.at(-1);let sequence=0;
    const emit=(price,live,observed_at)=>socket.onmessage({data:JSON.stringify({type:'bar',symbol:info.id,timeframe:'1m',generation:subscription.generation,sequence:++sequence,live,observed_at,bar:{time:Date.now()-120000,closeTime:Date.now()-60000,open:price,high:price,low:price,close:price,volume:1,closed:true}})});
    emit(90,false,Date.now()-60000);const ignoredHistory=!!paper.account.pending;
    emit(94,true,Date.now()+1);emit(80,true,Date.now()-60000);
    const result={ignoredHistory,fill:paper.account.position?.price,latest:paper.account.price,repaired};paper.dispose();provider.destroy();return result;
  `),{ignoredHistory:true,fill:94,latest:94,repaired:3})
})
