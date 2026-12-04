import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test, { after } from 'node:test'
import ts from 'typescript'
import { browserSession } from './helpers/browserSession.mjs'

const step=300_000,end=Math.floor(Date.now()/step)*step
const info={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',name:'BTC/USDT',exchange:'binance',market:'spot',currency:'USDT',
  timeframes:['1m','5m','15m','30m','1h','4h','1d','1w','1M'],timezone:'Asia/Shanghai',session:'24x7',metadata:{mintick:.01,minmove:1,pricescale:100,pointvalue:1}}
const candles=(count,start,price=60000)=>Array.from({length:count},(_,i)=>{
  const close=price*Math.exp(.015*Math.sin(i/6)+i*.0001)
  const open=price*Math.exp(.015*Math.sin((i-1)/6)+(i-1)*.0001)
  return {time:start+i*step,closeTime:start+(i+1)*step,closed:true,open,high:Math.max(close,open)+45,low:Math.min(close,open)-55,close,volume:10}
})
function presentation(){
  const exports={},source=readFileSync(new URL('../src/modules/chartWorkspace/patternPresentation.ts',import.meta.url),'utf8')
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
  new Function('require','exports',code)(()=>{throw Error('Unexpected dependency')},exports)
  return exports
}
test('historical projection rebases every sample at the query close and reports median and quartiles',()=>{
  const {patternProjection,projectionPlot}=presentation()
  const query=candles(2,end-2*step,100)
  const match=(price,future)=>({bars:[{close:price}],future:future.map(close=>({close}))})
  const result=patternProjection(query,[match(10,[11,12]),match(20,[18,16])])
  assert.equal(result.count,2)
  assert.ok(Math.abs(result.median[1])<1e-12)
  assert.ok(Math.abs(result.lower[1]+5)<1e-12&&Math.abs(result.upper[1]-5)<1e-12)
  assert.equal(result.query.at(-1),0)
  assert.equal(result.horizon,2)
  const plot=projectionPlot(result)
  assert.ok(plot.current.startsWith('M')&&plot.median.startsWith('M')&&plot.band.endsWith('Z'))
  assert.equal(patternProjection(query,[]),undefined)
})

let browser
after(async()=>{await browser?.close()})

test('pattern windows fit their content while the overview stays anchored across searches',
{timeout:90_000,skip:!process.env.OPENTRADING_TEST_BROWSER},async()=>{
  browser??=await browserSession({publicSite:false})
  const page=await browser.page(await browser.context())
  try{
    await page.evaluate(`
      const {createApp,createPinia,nextTick,ref,computed}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      await import('/src/style.css');
      const {default:View}=await import('/src/components/chartWorkspace/WorkspacePatternSearch.vue');
      const bars=input.rows.slice(-64),start=input.end-1000*input.step;
      window.result={symbol:input.info,timeframe:'5m',query:bars,matches:Array.from({length:10},(_,i)=>({start:start-i*200*input.step,end:start+(bars.length-1)*input.step,similarity:90-i,bars:bars.map(bar=>({...bar,time:bar.time-1000*input.step,closeTime:bar.closeTime-1000*input.step})),future:bars.slice(0,30),future_change_pct:1.4})),examined_bars:975691,examined_windows:973431,partial:true,skipped_gaps:34};
      const job=ref(),busy=ref(false);
      window.controller={open:ref(true),picking:ref(false),bars:ref(64),lookback:ref('all'),horizon:ref(30),matchAmplitude:ref(false),searchFrom:ref(''),searchTo:ref(''),job,selected:ref(0),error:ref(''),symbol:ref(input.info),timeframe:ref('5m'),timeZone:ref('Asia/Shanghai'),busy,result:computed(()=>job.value?.result),match:computed(()=>job.value?.result?.matches[0]),percent:computed(()=>busy.value?99:undefined),cancelling:ref(false),submitting:ref(false),query:ref(bars),current:ref(bars.slice(-20)),cutoff:()=>Date.now(),pick(){},search(){},cancel(){},clearRange(){},saveSettings(){}};
      window.app=createApp(View,{controller}).use(i18n).use(createPinia());app.mount('#app');
      window.settle=async()=>{await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
      window.phase=value=>{busy.value=value==='loading';job.value=['result','complete','empty'].includes(value)?{status:'completed',result:{...result,partial:value==='result',matches:value==='empty'?[]:result.matches}}:value==='loading'?{status:'running',progress:{phase:'ranking',completed:99,total:100}}:undefined};
      window.capture=()=>{const box=node=>{const r=node.getBoundingClientRect();return [r.x,r.y,r.width,r.height].map(value=>Math.round(value*100)/100)};
        const selectors=['.cw-pattern-dialog','.pattern-header','.pattern-content','.pattern-overview','.pattern-live-card','.pattern-query-card','.pattern-projection-card','.pattern-live-card canvas','.pattern-query-card canvas','.pattern-projection','.pattern-results-heading','.pattern-footer'];
        return Object.fromEntries([...selectors.map(selector=>[selector,box(document.querySelector(selector))]),...[...document.querySelectorAll('.pattern-actions>button')].map((node,index)=>['action-'+index,box(node)])]);};
      window.sample=async()=>{const samples=[];for(let n=0;n<12;n++){await new Promise(requestAnimationFrame);samples.push(capture())}return samples};
      window.i18n=i18n;await settle();
    `,{info,rows:candles(100,end-100*step),end,step})
    const changes=[]
    for(const width of [1440,1280,1024,800,720,390]){
      await page.viewport(width,900)
      for(const language of ['zh-CN','en']){
        const result=await page.evaluate(`
          i18n.global.locale.value=input.language;phase('idle');document.querySelector('.pattern-content').scrollTop=0;await settle();
          const initial=capture(),samples=[];for(const state of ['loading','result','loading','complete','empty']){phase(state);samples.push(...await sample())}
          const shifts=samples.flatMap((layout,frame)=>Object.entries(layout).flatMap(([key,box])=>{
            const delta=box.map((value,index)=>Math.round((value-initial[key][index])*100)/100);
            // Result rows grow the window, while its top and existing charts stay fixed.
            const changed=delta.some((value,index)=>Math.abs(value)>.5&&!(['.cw-pattern-dialog','.pattern-content'].includes(key)&&index===3)&&!(key==='.pattern-footer'&&index===1));
            return changed?[{frame,element:key,delta}]:[];
          }));
          const dialog=document.querySelector('.cw-pattern-dialog').getBoundingClientRect(),content=document.querySelector('.pattern-content'),children=[...content.children].filter(node=>node.checkVisibility()&&node.getBoundingClientRect().height>0);
          const tail=content.getBoundingClientRect().bottom-Math.max(...children.map(node=>node.getBoundingClientRect().bottom));
          return {width:innerWidth,language:input.language,shifts:[...new Map(shifts.map(item=>[item.element, item])).values()],bounded:dialog.top>=0&&dialog.bottom<=innerHeight,tail};
        `,{language})
        if(result.shifts.length||!result.bounded||result.tail>32)changes.push(result)
      }
    }
    console.log('Pattern result window audit:',JSON.stringify(changes))
    assert.deepEqual(changes,[],'searches must preserve the overview and empty result windows must not reserve a blank result grid')
  }finally{await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})

test('three-card pattern overview keeps live candles short and selection fixed, with manual search and native history panning',
{timeout:90_000,skip:!process.env.OPENTRADING_TEST_BROWSER},async()=>{
  browser??=await browserSession({publicSite:false})
  const bodies=[],historyHttp=[],rows=candles(240,end-240*step);let sequence=0,hold=true
  browser.respond('/api/v1/chart-workspace/bars',req=>{
    const query=Object.fromEntries(new URL(req.url,'http://127.0.0.1').searchParams);historyHttp.push(query)
    assert.match(query.start,/^\d+$/,'history start must serialize as an integer')
    assert.match(query.end,/^\d+$/,'history end must serialize as an integer')
    const start=Number(query.start),finish=Number(query.end),limit=Number(query.limit)
    assert.ok(Number.isSafeInteger(start)&&Number.isSafeInteger(finish)&&finish>=start)
    assert.ok(limit>0&&limit<=1000)
    const size=({'5m':step,'15m':3*step,'1h':12*step,'4h':48*step})[query.timeframe]
    assert.ok(size,'Unexpected history timeframe: '+query.timeframe)
    const first=Math.ceil(start/size)*size,count=Math.max(0,Math.min(limit,Math.floor((finish-first)/size)+1))
    const bars=Array.from({length:count},(_,i)=>{const time=first+i*size,close=32000+Math.sin(time/size/6)*400;return {time,closeTime:time+size,closed:true,open:close-10,high:close+40,low:close-40,close,volume:10}})
    return {symbol:info,timeframe:query.timeframe,bars,source:'fixture',observed_at:Date.now()}
  })
  browser.respond('/api/v1/chart-workspace/pattern-searches',async req=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk)
    const body=JSON.parse(Buffer.concat(chunks).toString());bodies.push(body)
    const query=body.start?rows.filter(bar=>bar.time>=body.start&&bar.closeTime<=body.end):rows.slice(-body.bars)
    const matches=Array.from({length:6},(_,i)=>{
      const start=end-(1000+i*200)*step,past=candles(query.length,start,30000+i*3000)
      return {start,end:past.at(-1).closeTime,similarity:96.3-i,change_pct:1.4,future_change_pct:i%2?-.7:2.8,bars:past,future:candles(body.horizon,past.at(-1).closeTime,30500+i*3000)}
    })
    const result={symbol:info,timeframe:body.timeframe,query,matches,search_start:end-365*86400000,search_end:query[0].time,
      available_start:end-3000*step,available_end:query[0].time,examined_bars:3000,examined_windows:2911,skipped_gaps:0,partial:false,sources:['fixture'],algorithm:'mass+ohlc-constrained-dtw-v2'}
    const job={id:'pattern-'+(++sequence),created_at:Date.now(),status:'running',request:body,progress:{phase:'loading_history',completed:300,total:1000,examined_bars:1000},result:null,error:null}
    browser.respond('/api/v1/chart-workspace/pattern-searches/'+job.id,()=>hold?job:{...job,status:'completed',result})
    browser.respond('/api/v1/chart-workspace/pattern-searches/'+job.id+'/cancel',()=>({...job,status:'cancelled'}))
    return job
  })
  const page=await browser.page(await browser.context())
  try{
    await page.viewport(1440,1000)
    const idle=await page.evaluate(`
      const {createApp,createPinia,nextTick,createRouter,createMemoryHistory}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      (await import('/src/composables/useTheme.ts')).useTheme().theme.value='dark';
      await import('/src/style.css');
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');const info=input.info,rows=input.rows;
      const transportBars=chartApi.bars;
      window.feedWires=[];const NativeSocket=window.WebSocket;
      class FeedSocket {
        static OPEN=1;readyState=0;sent=[];sequences=new Map();
        constructor(url,protocols){if(!String(url).endsWith('/api/v1/chart-workspace/stream'))return new NativeSocket(url,protocols);feedWires.push(this);queueMicrotask(()=>{this.readyState=1;this.onopen?.()});}
        send(value){this.sent.push(JSON.parse(value))}close(){this.readyState=3;this.onclose?.()}
        emit(price){const channel=this.sent.slice().reverse().find(value=>value.type==='subscribe'&&value.symbol===info.id&&value.timeframe==='5m');if(!channel)throw Error('Missing 5m subscription');const sequence=(this.sequences.get(channel.generation)??0)+1;this.sequences.set(channel.generation,sequence);const open=rows[rows.length-1].close;this.onmessage({data:JSON.stringify({...channel,type:'bar',sequence,live:true,observed_at:Date.now(),bar:{time:input.end,closeTime:input.end+input.step,closed:false,open,high:Math.max(open,price)+25,low:Math.min(open,price)-25,close:price,volume:20}})});}
      }
      window.WebSocket=FeedSocket;window.barRequests=[];window.historyDelay=20;
      window.eth={...info,id:'binance:spot:ETHUSDT',symbol:'ETHUSDT',name:'ETH/USDT'};
      chartApi.symbols=async()=>[info,eth];chartApi.quotes=async()=>[];chartApi.documents=async()=>[];
      chartApi.runs=async()=>[];chartApi.runPage=async()=>({items:[],total:0,offset:0,limit:20});chartApi.capabilities=async()=>({supported:[],limited:[],unsupported:[]});
      chartApi.bars=async(q,signal)=>{
        const record={...q,aborted:false};barRequests.push(record);
        const historical=q.start!==undefined&&q.start<input.end-100*input.step;
        if(historical){await new Promise((resolve,reject)=>{const timer=setTimeout(resolve,historyDelay);const stop=()=>{record.aborted=true;clearTimeout(timer);reject(new DOMException('Aborted','AbortError'))};if(signal?.aborted)stop();else signal?.addEventListener('abort',stop,{once:true})});}
        if(historical)return transportBars(q,signal);
        return {symbol:q.symbol===eth.id?eth:info,timeframe:q.timeframe,bars:rows.filter(b=>(q.start===undefined||b.time>=q.start)&&(q.end===undefined||b.time<=q.end)).slice(-(q.limit??1000)),source:'fixture',observed_at:Date.now()};
      };
      chartApi.save=async(kind,id,body)=>({id,name:body.name,data:body.data,version:1,updated_at:Date.now()});
      const {default:Page}=await import('/src/views/ChartWorkspace.vue');
      const router=createRouter({history:createMemoryHistory(),routes:[{path:'/',name:'Dashboard',component:Page}]});
      await router.push('/?symbol='+encodeURIComponent(info.id)+'&timeframe=5m');await router.isReady();
      const app=createApp(Page);app.use(i18n);app.use(createPinia());app.use(router);window.vm=app.mount('#app');window.app=app;
      document.documentElement.style.height='100%';document.body.style.cssText='margin:0;height:100vh';document.querySelector('#app').style.height='100%';
      window.wait=async fn=>{const end=performance.now()+10000;while(!fn()){if(performance.now()>end)throw Error('UI did not settle: '+document.body.innerText.slice(-900)+' '+JSON.stringify({errors:window.errors,job:window.patterns?.job.value,error:window.patterns?.error.value,submitting:window.patterns?.submitting.value}));await new Promise(r=>setTimeout(r,25))}await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
      window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
      await wait(()=>document.querySelector('.cw-periods button[aria-pressed="true"]')?.textContent==='5分'&&!document.querySelector('.cw-loading'));
      window.originalWidth=document.querySelector('.cw-chart').getBoundingClientRect().width;
      window.patterns=vm.$.setupState.patternsController;
      window.dialogBounds=()=>{const r=document.querySelector('.cw-pattern-dialog').getBoundingClientRect();return [r.x,r.y,r.width,r.height]};
      window.patternLayout=()=>{
        const box=element=>{const r=element.getBoundingClientRect();return [r.x,r.y,r.width,r.height].map(value=>Math.round(value*100)/100)};
        const selectors=['.cw-pattern-dialog','.pattern-header','.pattern-content','.pattern-overview','.pattern-live-card','.pattern-query-card','.pattern-projection-card','.pattern-live-card canvas','.pattern-query-card canvas','.pattern-projection','.pattern-results-heading','.pattern-footer'];
        return Object.fromEntries([...selectors.map(selector=>[selector,box(document.querySelector(selector))]),...[...document.querySelectorAll('.pattern-actions>button')].map((button,index)=>['action-'+index,box(button)])]);
      };
      window.layoutSamples=[];window.samplePatternLayout=()=>{const layout=patternLayout(),last=layoutSamples[layoutSamples.length-1];if(!last||JSON.stringify(last.layout)!==JSON.stringify(layout))layoutSamples.push({phase:patterns.busy.value?'loading':patterns.result.value?'result':'idle',layout});};
      window.startLayoutCapture=()=>{window.capturingLayout=true;samplePatternLayout();const frame=()=>{if(!capturingLayout)return;samplePatternLayout();window.layoutFrame=requestAnimationFrame(frame)};window.layoutFrame=requestAnimationFrame(frame)};
      const toolbar=[...document.querySelectorAll('.cw-header button')];
      const icons=['回放','相似走势'].every(name=>toolbar.find(b=>b.textContent.trim()===name)?.querySelector('svg.cw-icon[aria-hidden="true"]'));
      toolbar.find(b=>b.textContent.trim()==='相似走势').click();
      await wait(()=>document.querySelector('.cw-pattern-dialog')&&patterns.timeframe.value==='5m'&&patterns.preview.value.length===64);
      await new Promise(r=>setTimeout(r,150));
      const cards=[...document.querySelectorAll('.pattern-overview>.pattern-chart-card')],rects=cards.map(card=>card.getBoundingClientRect());
      return {bounds:dialogBounds(),count:patterns.preview.value.length,label:document.querySelector('.pattern-search-action').textContent.trim(),icons,
        titles:cards.map(card=>card.querySelector('header>span').textContent),sameRow:rects.every(rect=>Math.abs(rect.top-rects[0].top)<1),ordered:rects[0].right<rects[1].left&&rects[1].right<rects[2].left,
        live:Number(document.querySelector('.pattern-live-card .pattern-candles').dataset.candles),selected:Number(document.querySelector('.pattern-query-card .pattern-candles').dataset.candles),heights:[...document.querySelectorAll('.pattern-overview canvas,.pattern-overview .pattern-projection')].map(element=>element.getBoundingClientRect().height)};
    `,{info,rows,end,step})
    assert.equal(bodies.length,0,'opening the dialog must not start a search')
    assert.equal(idle.count,64);assert.equal(idle.label,'开始');assert.ok(idle.icons)
    assert.equal(idle.bounds[2],1040);assert.ok(idle.bounds[3]<600,'the idle window should fit the overview without an empty result grid')
    assert.deepEqual(idle.titles,['实时行情','所选走势','后续推演']);assert.ok(idle.sameRow&&idle.ordered)
    assert.equal(idle.live,20);assert.equal(idle.selected,64);assert.ok(idle.heights.every(height=>height===240))
    if(process.env.OPENTRADING_TEST_ARTIFACTS)writeFileSync(path.join(process.env.OPENTRADING_TEST_ARTIFACTS,'patterns-floating-idle.png'),await page.screenshot())
    const loading=await page.evaluate(`startLayoutCapture();document.querySelector('.pattern-search-action').click();await wait(()=>patterns.job.value?.id==='pattern-1'&&patterns.busy.value);return dialogBounds();`)
    assert.deepEqual(loading.slice(0,3),idle.bounds.slice(0,3),'loading must preserve the dialog anchor and width')
    assert.ok(loading[3]>=idle.bounds[3]&&loading[3]<=840)
    const streamed=await page.evaluate(`
      const snapshot=JSON.stringify(patterns.query.value),canvas=document.querySelector('.pattern-live-card canvas'),before=canvas.toDataURL(),selected=document.querySelector('.pattern-query-card canvas').toDataURL();
      await wait(()=>feedWires[0]?.sent.some(value=>value.type==='subscribe'&&value.timeframe==='5m'));
      feedWires[0].emit(62345);await wait(()=>patterns.current.value[patterns.current.value.length-1]?.close===62345&&canvas.toDataURL()!==before);
      window.matchSnapshot=snapshot;return {sameQuery:JSON.stringify(patterns.query.value)===snapshot,sameSelectedChart:document.querySelector('.pattern-query-card canvas').toDataURL()===selected,price:document.querySelector('.pattern-current-price').textContent,title:document.querySelector('.pattern-live-card>header>span').textContent,wires:feedWires.length,bounds:dialogBounds()};
    `)
    assert.ok(streamed.sameQuery&&streamed.sameSelectedChart);assert.equal(streamed.price,'62,345');assert.equal(streamed.title,'实时行情');assert.equal(streamed.wires,1);assert.deepEqual(streamed.bounds,loading)
    assert.equal(bodies.length,1,'live ticks must not start a new pattern search')
    hold=false
    const completed=await page.evaluate(`await wait(()=>document.querySelectorAll('.pattern-match-card').length===6);return dialogBounds();`)
    assert.deepEqual(completed.slice(0,3),idle.bounds.slice(0,3),'results must preserve the dialog anchor and width')
    assert.ok(completed[3]>=idle.bounds[3]&&completed[3]<=840)
    const layouts=await page.evaluate(`samplePatternLayout();capturingLayout=false;cancelAnimationFrame(layoutFrame);return layoutSamples;`)
    const baseline=layouts[0].layout,shifts=layouts.slice(1).map(sample=>({phase:sample.phase,changes:Object.entries(sample.layout).flatMap(([key,box])=>{
      const delta=box.map((value,index)=>Math.round((value-baseline[key][index])*100)/100);
      return delta.some((value,index)=>Math.abs(value)>.05&&!(['.cw-pattern-dialog','.pattern-content'].includes(key)&&index===3)&&!(key==='.pattern-footer'&&index===1))?[{element:key,delta}]:[]
    })})).filter(sample=>sample.changes.length)
    console.log('Pattern search layout shifts:',JSON.stringify(shifts))
    assert.deepEqual(shifts,[],'internal cards, charts and toolbar controls must stay fixed throughout the search transition')
    assert.equal(bodies[0].timeframe,'5m')
    assert.equal(bodies[0].bars,64)
    assert.equal(bodies[0].horizon,30)
    assert.equal(bodies[0].search_start,0)
    assert.equal(bodies[0].end,end,'the default search must use the previewed closed candles')
    const afterResult=await page.evaluate(`
      const projection=document.querySelector('.projection-median').getAttribute('d'),query=JSON.stringify(patterns.query.value),selected=document.querySelector('.pattern-query-card canvas').toDataURL();
      feedWires[0].emit(62360);await wait(()=>document.querySelector('.pattern-current-price').textContent==='62,360');
      return {sameQuery:JSON.stringify(patterns.query.value)===query,sameSelectedChart:document.querySelector('.pattern-query-card canvas').toDataURL()===selected,sameProjection:document.querySelector('.projection-median').getAttribute('d')===projection};
    `)
    assert.ok(afterResult.sameQuery&&afterResult.sameSelectedChart&&afterResult.sameProjection,'live prices must not change the selected chart, completed query or projection')
    const rendered=await page.evaluate(`
      const dialog=document.querySelector('.cw-pattern-dialog');
      const green=element=>{const canvas=element.querySelector('canvas'),pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;let count=0;for(let i=0;i<pixels.length;i+=4)if(pixels[i+1]>45&&pixels[i+1]>pixels[i]*1.4&&pixels[i+1]>pixels[i+2]*1.15)count++;return count};
      const bodyWidth=element=>{const canvas=element.querySelector('canvas'),pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;let longest=0;for(let y=0;y<canvas.height;y++){let run=0;for(let x=0;x<canvas.width;x++){const i=(y*canvas.width+x)*4,colored=pixels[i+3]===255&&((pixels[i]===18&&pixels[i+1]===185&&pixels[i+2]===154)||(pixels[i]===242&&pixels[i+1]===103&&pixels[i+2]===118));run=colored?run+1:0;longest=Math.max(longest,run)}}return longest/(canvas.width/canvas.clientWidth)};
      const svg=dialog.querySelector('.pattern-projection svg');
      return {sameWidth:Math.abs(document.querySelector('.cw-chart').getBoundingClientRect().width-originalWidth)<1,settings:!!dialog.querySelector('input,select'),queryCandles:green(dialog.querySelector('.pattern-query-card')),liveBody:bodyWidth(dialog.querySelector('.pattern-live-card')),selectedBody:bodyWidth(dialog.querySelector('.pattern-query-card')),matchCandles:[...dialog.querySelectorAll('.pattern-match-card')].map(green),projection:dialog.querySelector('.projection-median')?.getAttribute('d'),projectionFits:Math.abs(svg.viewBox.baseVal.width-svg.clientWidth)<1&&svg.clientHeight===240,missing:dialog.innerText.includes('chartWorkspace.'),overflow:dialog.scrollWidth>dialog.clientWidth};
    `)
    assert.ok(rendered.sameWidth&&!rendered.settings&&!rendered.missing&&!rendered.overflow,JSON.stringify(rendered))
    assert.ok(rendered.queryCandles>100&&rendered.matchCandles.every(count=>count>100))
    assert.ok(rendered.projection.length>100)
    assert.ok(rendered.liveBody>=6&&rendered.liveBody>rendered.selectedBody+2&&rendered.projectionFits,JSON.stringify(rendered))
    if(process.env.OPENTRADING_TEST_ARTIFACTS)writeFileSync(path.join(process.env.OPENTRADING_TEST_ARTIFACTS,'patterns-floating-dark.png'),await page.screenshot())
    const history=await page.evaluate(`
      document.querySelector('.pattern-match-card').click();await wait(()=>document.querySelector('.pattern-history-chart canvas'));
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      window.historyRenderer=WorkspaceRenderer.forHost(document.querySelector('.pattern-history-chart'));
      await wait(()=>document.querySelector('.pattern-history-chart').getAttribute('aria-busy')==='false'&&historyRenderer.priceBars.length>100);
      window.historyRows=()=>historyRenderer.priceBars;
      window.historyDrag=async()=>{const canvases=document.querySelectorAll('.pattern-history-chart canvas'),rect=canvases[canvases.length-1].getBoundingClientRect();return {left:rect.left,width:rect.width,y:rect.top+rect.height*.45};};
      return {first:historyRows()[0].time,last:historyRows()[historyRows().length-1].time,matchStart:patterns.match.value.start,matchEnd:patterns.match.value.end};
    `)
    assert.equal(history.first,history.matchStart-60*step)
    assert.equal(history.last,history.matchEnd+59*step)
    const historyReadsBeforeDrag=historyHttp.length
    await page.evaluate(`historyRenderer.setVisibleRange({from:input.matchStart-10*input.step+.375,to:input.matchEnd+10*input.step+.625});await new Promise(r=>setTimeout(r,100));`,{...history,step})
    await page.evaluate(`
      window.historySetWrites=0;const original=historyRenderer.setVisibleRange;
      window.restoreHistoryPan=()=>{historyRenderer.setVisibleRange=original};
      historyRenderer.setVisibleRange=function(range){historySetWrites++;return original.call(this,range)};
      window.historySpacing=historyRenderer.coords.getViewport().barSpacing;
      window.checkHistoryPaint=async()=>{
        const settle=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        const capture=()=>[...document.querySelectorAll('.pattern-history-chart canvas')].map(canvas=>{
          if(!canvas.width||!canvas.height)return [canvas.width,canvas.height,0];
          const context=canvas.getContext('2d');let hash=2166136261;
          if(!context){const image=canvas.toDataURL();for(let i=0;i<image.length;i++)hash=Math.imul(hash^image.charCodeAt(i),16777619);return [canvas.width,canvas.height,hash>>>0];}
          const pixels=context.getImageData(0,0,canvas.width,canvas.height).data;
          for(let i=0;i<pixels.length;i+=16)for(let c=0;c<4;c++)hash=Math.imul(hash^pixels[i+c],16777619);
          return [canvas.width,canvas.height,hash>>>0];
        });
        await settle();const before=capture();historyRenderer.setBars(historyRows().slice(),{preserveView:true});await settle();
        return {before,after:capture()};
      };
    `)
    const drag=await page.evaluate(`return await historyDrag();`)
    await page.mouse('mouseMoved',drag.left+drag.width*.2,drag.y)
    await page.mouse('mousePressed',drag.left+drag.width*.2,drag.y,1)
    for(let i=1;i<=12;i++){
      await page.mouse('mouseMoved',drag.left+drag.width*(.2+.65*i/12),drag.y,1)
      await page.evaluate(`await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));`)
      if(i===6||i===12){
        const paint=await page.evaluate(`return await checkHistoryPaint();`)
        assert.deepEqual(paint.before,paint.after,'a held drag frame must match a clean repaint without residual pixels')
      }
    }
    if(process.env.OPENTRADING_TEST_ARTIFACTS)writeFileSync(path.join(process.env.OPENTRADING_TEST_ARTIFACTS,'patterns-history-drag.png'),await page.screenshot())
    await page.mouse('mouseReleased',drag.left+drag.width*.85,drag.y,0)
    await page.evaluate(`await new Promise(r=>setTimeout(r,300));`)
    for(let i=0;i<3;i++){
      await page.mouse('mouseMoved',drag.left+drag.width*.85,drag.y)
      await page.mouse('mousePressed',drag.left+drag.width*.85,drag.y,1)
      await page.mouse('mouseMoved',drag.left+drag.width*.2,drag.y,1)
      await page.mouse('mouseReleased',drag.left+drag.width*.2,drag.y,0)
      await page.evaluate(`await new Promise(r=>setTimeout(r,300));await wait(()=>document.querySelector('.pattern-history-chart').getAttribute('aria-busy')==='false');`)
    }
    const bounded=await page.evaluate(`
      const result={first:historyRows()[0].time,last:historyRows()[historyRows().length-1].time,writes:historySetWrites,spacing:historyRenderer.coords.getViewport().barSpacing,originalSpacing:historySpacing};
      restoreHistoryPan();return result;
    `)
    assert.equal(bounded.first,history.first);assert.equal(bounded.last,history.last)
    assert.equal(historyHttp.length,historyReadsBeforeDrag,'dragging must not fetch beyond the fixed 60-bar context')
    assert.equal(bounded.writes,0,'panning must never trigger a programmatic viewport correction')
    assert.ok(Math.abs(bounded.spacing-bounded.originalSpacing)<1e-6,'panning must preserve candle spacing')
    const higher=await page.evaluate(`
      const fractional=historyRenderer.getVisibleRange();historyRenderer.setVisibleRange({from:fractional.from+.375,to:fractional.to+1.625});
      await new Promise(r=>setTimeout(r,300));
      const choose=label=>[...document.querySelectorAll('.pattern-history-periods button')].find(button=>button.textContent===label).click();
      choose('15分');
      await wait(()=>document.querySelector('.pattern-history-chart').getAttribute('aria-busy')==='false'&&historyRows().length>40&&historyRows()[1].time-historyRows()[0].time===900000);
      const fifteenSpan=historyRenderer.getVisibleRange();
      choose('1小时');
      await wait(()=>document.querySelector('.pattern-history-chart').getAttribute('aria-busy')==='false'&&historyRows()[1].time-historyRows()[0].time===3600000);
      const hourSpan=historyRenderer.getVisibleRange();
      choose('4小时');
      await wait(()=>document.querySelector('.pattern-history-chart').getAttribute('aria-busy')==='false'&&historyRows()[1].time-historyRows()[0].time===14400000);
      const title=document.querySelector('.pattern-history-heading>strong').getBoundingClientRect(),periods=document.querySelector('.pattern-history-periods').getBoundingClientRect();
      return {fifteenSpan,hourSpan,active:document.querySelector('.pattern-history-periods [aria-pressed="true"]').textContent,main:patterns.timeframe.value,inline:periods.left>title.right&&Math.abs(periods.top-title.top)<20,dropdown:!!document.querySelector('.pattern-history-dialog select'),error:document.querySelector('.pattern-history-error')?.textContent};
    `)
    assert.ok(higher.hourSpan.to-higher.hourSpan.from>higher.fifteenSpan.to-higher.fifteenSpan.from)
    assert.equal(higher.active,'4小时');assert.equal(higher.main,'5m');assert.ok(higher.inline&&!higher.dropdown&&!higher.error,JSON.stringify(higher))
    assert.ok(historyHttp.length>=4&&historyHttp.some(query=>query.timeframe==='4h'))
    if(process.env.OPENTRADING_TEST_ARTIFACTS)writeFileSync(path.join(process.env.OPENTRADING_TEST_ARTIFACTS,'patterns-history-context.png'),await page.screenshot())
    const superseded=await page.evaluate(`
      historyDelay=300;const choose=label=>[...document.querySelectorAll('.pattern-history-periods button')].find(button=>button.textContent===label).click(),before=barRequests.length;
      choose('15分');await wait(()=>barRequests.length>before);
      choose('1小时');
      await wait(()=>document.querySelector('.pattern-history-chart').getAttribute('aria-busy')==='false'&&historyRows()[1].time-historyRows()[0].time===3600000);
      historyDelay=20;return barRequests.slice(before).some(q=>q.timeframe==='15m'&&q.aborted);
    `)
    assert.ok(superseded,'switching timeframe must cancel the previous history request')
    await page.evaluate(`document.querySelector('.pattern-history-actions button').click();await wait(()=>!document.querySelector('.pattern-history-dialog'));`)
    const selection=await page.evaluate(`
      document.querySelector('.pattern-actions button').click();
      await wait(()=>document.querySelector('.pattern-pick-toast')&&!document.querySelector('.pattern-scrim'));
      const chart=vm.$.setupState.workspace.active.chart,cell=vm.$.setupState.workspace.active;
      chart.setVisibleRange({from:input.end-120*input.step,to:input.end+4*input.step});
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const rect=cell.host.querySelector('canvas').getBoundingClientRect();
      return {x:rect.left+rect.width*.25,y:rect.top+rect.height*.4,to:rect.left+rect.width*.65};
    `,{end,step})
    await page.mouse('mouseMoved',selection.x,selection.y)
    await page.mouse('mousePressed',selection.x,selection.y,1)
    await page.mouse('mouseMoved',selection.to,selection.y,1)
    await page.mouse('mouseReleased',selection.to,selection.y,0)
    const picked=await page.evaluate(`
      await wait(()=>patterns.range.value&&!patterns.picking.value&&document.querySelector('.pattern-scrim'));
      await new Promise(r=>setTimeout(r,150));
      if(patterns.job.value||document.querySelector('.pattern-match-card'))throw Error('A new selection must clear the previous results');
      return {range:patterns.range.value,bounds:dialogBounds(),count:patterns.preview.value.length,selected:Number(document.querySelector('.pattern-query-card .pattern-candles').dataset.candles),live:Number(document.querySelector('.pattern-live-card .pattern-candles').dataset.candles)};
    `)
    assert.equal(bodies.length,1,'finishing a selection must wait for Start')
    assert.ok(picked.count>=12);assert.deepEqual(picked.bounds,idle.bounds)
    assert.equal(picked.selected,picked.count);assert.equal(picked.live,20)
    await page.evaluate(`document.querySelector('.pattern-search-action').click();await wait(()=>patterns.job.value?.id==='pattern-2'&&!patterns.busy.value);`)
    assert.equal(bodies[1].start,picked.range.start)
    assert.equal(bodies[1].end,picked.range.end)
    await page.evaluate(`
      document.querySelector('[aria-label="搜索设置"]').click();await wait(()=>document.querySelector('.pattern-settings'));
      const form=document.querySelector('.pattern-settings'),lengthInput=form.querySelector('input[type="number"]');
      lengthInput.value='80';lengthInput.dispatchEvent(new Event('input',{bubbles:true}));
      const select=form.querySelector('select');select.value='60';select.dispatchEvent(new Event('change',{bubbles:true}));
      form.requestSubmit();await wait(()=>!document.querySelector('.pattern-settings')&&!patterns.job.value&&patterns.preview.value.length===80);
      if(document.querySelector('.pattern-query-card .pattern-candles').dataset.candles!=='80'||document.querySelector('.pattern-live-card .pattern-candles').dataset.candles!=='20')throw Error('Live length must remain independent from the selected pattern length');
      await new Promise(r=>setTimeout(r,150));
    `)
    assert.equal(bodies.length,2,'applying settings must save them without starting a search')
    const saved=await page.evaluate(`return (await import('/src/modules/chartWorkspace/patternDefaults.ts')).readPatternDefaults();`)
    assert.equal(saved.bars,80);assert.equal(saved.horizon,60);assert.equal(saved.lookback,'all')
    await page.evaluate(`document.querySelector('.pattern-search-action').click();await wait(()=>patterns.job.value?.id==='pattern-3'&&!patterns.busy.value);`)
    assert.equal(bodies[2].bars,80)
    assert.equal(bodies[2].horizon,60)
    assert.equal(bodies[2].start,undefined)
    await page.evaluate(`(await import('/src/composables/useTheme.ts')).useTheme().theme.value='light';await new Promise(r=>setTimeout(r,100));`)
    if(process.env.OPENTRADING_TEST_ARTIFACTS)writeFileSync(path.join(process.env.OPENTRADING_TEST_ARTIFACTS,'patterns-floating-light.png'),await page.screenshot())
    await page.viewport(430,900)
    const compact=await page.evaluate(`await new Promise(r=>setTimeout(r,100));const dialog=document.querySelector('.cw-pattern-dialog'),rect=dialog.getBoundingClientRect();return {left:rect.left,right:rect.right,width:innerWidth,overflow:dialog.scrollWidth>dialog.clientWidth,errors};`)
    assert.ok(compact.left>=0&&compact.right<=compact.width&&!compact.overflow,JSON.stringify(compact))
    assert.deepEqual(compact.errors,[])
    if(process.env.OPENTRADING_TEST_ARTIFACTS)writeFileSync(path.join(process.env.OPENTRADING_TEST_ARTIFACTS,'patterns-floating-mobile.png'),await page.screenshot())
    hold=true
    await page.evaluate(`document.querySelector('.pattern-search-action').click();await wait(()=>patterns.job.value?.id==='pattern-4');await patterns.cancel();await wait(()=>patterns.job.value?.status==='cancelled');`)
    hold=false
    await page.viewport(1440,1000)
    const reopened=await page.evaluate(`
      [...document.querySelectorAll('.pattern-actions button')].find(button=>button.getAttribute('aria-label')==='关闭').click();
      [...document.querySelectorAll('.cw-periods button')].find(button=>button.textContent==='1小时').click();
      await wait(()=>document.querySelector('.cw-periods button[aria-pressed="true"]')?.textContent==='1小时'&&!document.querySelector('.cw-loading'));
      [...document.querySelectorAll('.cw-header button')].find(button=>button.textContent.trim()==='相似走势').click();
      await wait(()=>document.querySelector('.pattern-scrim')&&!patterns.job.value);
      await new Promise(r=>setTimeout(r,150));return dialogBounds();
    `)
    assert.equal(bodies.length,4,'opening after switching timeframe must still wait for Start')
    assert.deepEqual(reopened,idle.bounds)
    await page.evaluate(`
      document.querySelector('.pattern-search-action').click();
      await wait(()=>patterns.job.value?.id==='pattern-5'&&!patterns.busy.value);
      await vm.$.setupState.chart.selectSymbol(eth.id);
      await wait(()=>!document.querySelector('.pattern-scrim')&&![...document.querySelectorAll('.cw-header button')].some(button=>button.textContent.trim()==='相似走势'));
      await patterns.search();app.unmount();
    `)
    assert.equal(bodies[4].timeframe,'1h')
    assert.equal(bodies.length,5,'ETH must not send a pattern search request')
  }finally{await page.close()}
})
