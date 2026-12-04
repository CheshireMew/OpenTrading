import test, {after} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import {browserSession} from './helpers/browserSession.mjs'

test('the push worker displays a stable notification and opens only the same-origin chart',async()=>{
  const handlers={},shown=[],messages=[],navigated=[]
  const client={url:'https://trade.example/',postMessage:value=>messages.push(value),navigate:async url=>navigated.push(url),focus:async()=>navigated.push('focused')}
  const self={location:{origin:'https://trade.example'},addEventListener:(name,handler)=>{handlers[name]=handler},registration:{showNotification:async(...args)=>shown.push(args)},clients:{matchAll:async()=>[client]}}
  vm.runInNewContext(fs.readFileSync(new URL('../public/web-push-sw.js',import.meta.url),'utf8'),{self,URL,Uint8Array,atob})
  let pending
  handlers.push({data:{json:()=>({id:'event',ruleId:'rule',title:'BTC 100',body:'BTC crossed 100',symbol:'binance:spot:BTCUSDT',time:1000})},waitUntil:value=>{pending=value}})
  await pending;assert.equal(shown[0][1].tag,'opentrading-price:rule');assert.equal(messages[0].type,'opentrading:push')
  handlers.notificationclick({notification:{close(){},data:{symbol:'https://external.example/'}},waitUntil:value=>{pending=value}})
  await pending;assert.equal(new URL(navigated[0]).origin,'https://trade.example');assert.equal(new URL(navigated[0]).searchParams.get('symbol'),'https://external.example/')
})

let session
after(async()=>{await session?.close()})
const options={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER||process.env.OPENTRADING_TEST_COLLECT==='1'}
test('device opt-in syncs only price conditions, reconciles closed-page events and cleanly unsubscribes',options,async()=>{
  session??=await browserSession()
  const page=await session.page(await session.context())
  try{
    const result=await page.evaluate(`
      const {researchApi}=await import('/src/modules/research/api.ts');
      const db=await import('/src/modules/personal/browserDatabase.ts');
      const push=await import('/src/modules/research/webPush.ts');
      const nativeFetch=window.fetch,requests=[];let state,unsubscribed=0,permission=0,subscribed=false;
      const encode=bytes=>btoa(String.fromCharCode(...bytes)).replace(/=/g,'').replace(/\\+/g,'-').replace(/\\//g,'_');
      const publicKey=encode(new Uint8Array([4,...Array(64).fill(1)]));
      const subscription={toJSON:()=>({endpoint:'https://fcm.googleapis.com/fcm/send/browser-fixture',keys:{p256dh:publicKey,auth:encode(new Uint8Array(16))}}),unsubscribe:async()=>{unsubscribed++;subscribed=false;return true}};
      const registration={pushManager:{getSubscription:async()=>subscribed?subscription:null,subscribe:async()=>{subscribed=true;return subscription}}};
      Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:{register:async()=>registration,ready:Promise.resolve(registration),getRegistration:async()=>registration}});
      window.PushManager=class{};window.Notification=class{static permission='granted';static requestPermission=async()=>{permission++;return 'granted'}};
      window.fetch=async(url,init={})=>{
        if(!String(url).includes('/push/'))return nativeFetch(url,init);
        const method=init.method??'GET';requests.push({path:String(url),method,body:init.body?JSON.parse(init.body):undefined});
        const json=(body,status=200)=>new Response(JSON.stringify(body),{status});
        if(String(url).endsWith('/options'))return json({publicKey,maxRules:100});
        if(method==='GET')return state?json(state):json({detail:'missing'},404);
        if(method==='POST'&&String(url).endsWith('/pause')){state={...state,enabled:false,revision:state.revision+1};return json(state)}
        if(method==='DELETE'){state=undefined;return new Response(null,{status:204})}
        const body=JSON.parse(init.body),previous=state;
        state={revision:(previous?.revision??0)+1,enabled:true,rules:body.rules.map(rule=>previous?.rules.find(old=>old.id===rule.id&&old.version===rule.version)??{id:rule.id,version:rule.version,enabled:true}),events:(previous?.events??[]).filter(event=>!body.acknowledged.includes(event.id))};
        return json(state);
      };
      const rule=await researchApi.createAlert({symbol:'BTC/USDT',name:'BTC 100',metric:'price',operator:'crosses_above',threshold:100,enabled:true,cooldownMinutes:1,notificationChannels:['in_app','windows'],configuration:{chartSymbolId:'binance:spot:BTCUSDT',initialPrice:90,once:true}});
      await push.enableWebPush();if(push.webPushError.value)throw Error(push.webPushError.value);
      const first=requests.find(row=>row.method==='PUT').body;
      state.rules[0].enabled=false;state.rules[0].lastTriggeredAt=Date.now();state.events=[{id:'offline-event',ruleId:rule.id,ruleVersion:1,title:'BTC 100',body:'BTC crossed 100',symbol:'binance:spot:BTCUSDT',time:Date.now(),price:105,once:true}];
      await push.syncWebPush();await push.syncWebPush();
      const data=await researchApi.getWorkbench(20,1);
      const device=await db.personalTransaction(['metadata'],'readonly',tx=>db.idbValue(tx.objectStore('metadata').get('web-push-device')));
      const backup=await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).exportBrowserData();
      await push.disableWebPush();
      return {enabled:push.webPushEnabled.value,error:push.webPushError.value,permission,unsubscribed,first,alertCount:data.alerts.length,
        eventCount:data.events.filter(event=>event.id==='push:offline-event').length,leaked:JSON.stringify(backup).includes(device.token),removed:requests.some(row=>row.method==='DELETE')};
    `)
    assert.equal(result.error,'');assert.equal(result.enabled,false);assert.equal(result.unsubscribed,1);assert.equal(result.permission,1)
    assert.equal(result.first.rules.length,1);assert.equal(result.first.rules[0].symbol,'binance:spot:BTCUSDT')
    assert.equal(Object.hasOwn(result.first,'notes'),false);assert.equal(result.alertCount,0);assert.equal(result.eventCount,1)
    assert.equal(result.leaked,false);assert.equal(result.removed,true)
  }finally{await page.close()}
})

test('a server one-shot receipt cannot remove a newer browser edit',options,async()=>{
  session??=await browserSession()
  const page=await session.page(await session.context())
  try{
    const result=await page.evaluate(`
      const {researchApi}=await import('/src/modules/research/api.ts');const {reconcilePushState}=await import('/src/modules/research/webPush.ts');
      const draft={symbol:'BTC/USDT',name:'BTC',metric:'price',operator:'gte',threshold:100,enabled:true,cooldownMinutes:1,notificationChannels:['windows'],configuration:{chartSymbolId:'binance:spot:BTCUSDT',once:true}};
      const rule=await researchApi.createAlert(draft);await researchApi.updateAlert(rule.id,{...draft,threshold:110,expectedVersion:1});
      await reconcilePushState({revision:1,enabled:true,rules:[{id:rule.id,version:1,enabled:false,lastTriggeredAt:Date.now()}],events:[]});
      const current=(await researchApi.getWorkbench(1,1)).alerts[0];return {version:current.version,threshold:current.threshold};
    `)
    assert.deepEqual(result,{version:2,threshold:110})
  }finally{await page.close()}
})

test('technical background opt-in shares only saved rules, reconciles exact signals and hands its final cursor back on disable',options,async()=>{
  session??=await browserSession();const page=await session.page(await session.context())
  try{
    const result=await page.evaluate(`
      const {researchApi}=await import('/src/modules/research/api.ts');
      const push=await import('/src/modules/research/webPush.ts');
      const {recordBrowserTechnical}=await import('/src/modules/research/browserTechnicalAlerts.ts');
      const {createApp,h,ref,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      const Component=(await import('/src/components/chartWorkspace/WorkspaceTechnicalAlerts.vue')).default;
      await import('/src/style.css');
      const symbol='binance:spot:TESTUSDT',start=Math.floor(Date.now()/60000)*60000-3600000,through=start+180000;
      const spec={version:1,kind:'pine',source:'//@version=6\\nindicator("Saved")\\nalertcondition(close>100,"Above","Saved script")',timeframe:'1m',engine:'0.9.34/opentrading-25',symbols:[symbol],seeds:{[symbol]:{start,through}}};
      const price=await researchApi.createAlert({symbol:'TEST',name:'Price',metric:'price',operator:'gte',threshold:100,enabled:true,cooldownMinutes:1,notificationChannels:['windows'],configuration:{chartSymbolId:symbol,once:false}});
      const technical=await researchApi.createAlert({symbol:'TEST',name:'Saved Pine',metric:'chart_technical',operator:'gte',threshold:1,enabled:true,cooldownMinutes:0,notificationChannels:['in_app','windows'],configuration:{chartSymbolId:symbol,once:false,technical:JSON.stringify(spec),technicalState:JSON.stringify({version:1,symbols:{[symbol]:{seed_start:start,through}}})}});
      const nativeFetch=window.fetch,requests=[];let state,stopped=false,failPause=false;
      const publicKey=btoa(String.fromCharCode(4,...Array(64).fill(1))).replace(/=/g,'').replace(/\\+/g,'-').replace(/\\//g,'_');
      const subscription={toJSON:()=>({endpoint:'https://fcm.googleapis.com/fcm/send/technical-fixture',keys:{p256dh:publicKey,auth:'AAAAAAAAAAAAAAAAAAAAAA'}}),unsubscribe:async()=>true};
      const registration={pushManager:{getSubscription:async()=>subscription,subscribe:async()=>subscription}};
      Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:{register:async()=>registration,ready:Promise.resolve(registration),getRegistration:async()=>registration}});
      window.PushManager=class{};window.Notification=class{static permission='granted';static requestPermission=async()=>'granted'};
      window.fetch=async(url,init={})=>{
        if(!String(url).includes('/push/'))return nativeFetch(url,init);
        const method=init.method??'GET';requests.push({path:String(url),method,body:init.body?JSON.parse(init.body):undefined});
        const json=(body,status=200)=>new Response(JSON.stringify(body),{status});
        if(String(url).endsWith('/options'))return json({publicKey,technical:true,maxRules:100});
        if(method==='GET')return state?json(state):json({detail:'missing'},404);
        if(method==='POST'){
          if(failPause){failPause=false;return json({detail:'Pause temporarily unavailable'},502)}
          stopped=true;const row=state.rules.find(rule=>rule.id===technical.id);row.technicalState=JSON.stringify({version:1,symbols:{[symbol]:{seed_start:start,through:through+240000}}});
          state={...state,enabled:false,revision:state.revision+1};return json(state);
        }
        if(method==='DELETE'){state=undefined;return new Response(null,{status:204})}
        const body=JSON.parse(init.body),previous=state;
        state={revision:(previous?.revision??0)+1,enabled:true,rules:body.rules.map(rule=>previous?.rules.find(old=>old.id===rule.id&&old.version===rule.version)??{id:rule.id,version:rule.version,kind:rule.kind,enabled:true,technicalState:rule.technicalState,technicalErrors:'{}'}),events:(previous?.events??[]).filter(event=>!body.acknowledged.includes(event.id))};
        return json(state);
      };
      const waitFor=async check=>{const until=performance.now()+8000;while(!check()){if(performance.now()>until)throw Error('Push did not settle: '+push.webPushError.value);await new Promise(resolve=>setTimeout(resolve,10))}};
      await push.enableWebPush();if(push.webPushError.value)throw Error(push.webPushError.value);
      const first=requests.find(row=>row.method==='PUT').body.rules;
      const controller={technicalAlerts:ref([technical]),saving:ref(false),symbols:ref([{id:symbol,name:'TEST',symbol:'TESTUSDT',market:'spot',timeframes:['1m']}]),workspace:ref(),error:ref('')};
      const host=document.querySelector('#app'),app=createApp({render:()=>h(Component,{controller,scripts:[],watchlists:[]})}).use(i18n);app.mount(host);await nextTick();
      const hint=document.querySelector('.technical-background').textContent;
      document.querySelector('.technical-background button').click();await waitFor(()=>!push.webPushBusy.value&&push.webPushTechnicalEnabled.value);
      const uploaded=requests.filter(row=>row.method==='PUT').at(-1).body.rules.find(rule=>rule.kind==='technical');
      const owned=(await push.backgroundTechnicalVersions()).get(technical.id)===technical.version;
      const skipped=await recordBrowserTechnical(technical,symbol,{through:through+60000,spec:{seed_start:start},alerts:[]});
      const row=state.rules.find(rule=>rule.id===technical.id);row.technicalState=JSON.stringify({version:1,symbols:{[symbol]:{seed_start:start,through:through+120000}}});row.technicalErrors=JSON.stringify({[symbol]:'Source gap'});
      const event={ruleId:technical.id,ruleVersion:1,kind:'technical',title:'Saved Pine',body:'Script signal',symbol,time:through+60000,price:102,once:false,timeframe:'1m',technicalType:'pine',sourceEvent:{id:'signal-1',time:through+60000,bar_time:through,type:'alert',title:'Above',message:'Saved script'}};
      state.events=[{...event,id:'first'},{...event,id:'duplicate'},{...event,id:'distinct',sourceEvent:{...event.sourceEvent,id:'signal-2'}}];
      await push.syncWebPush();const current=(await researchApi.getWorkbench(50,1)).alerts.find(rule=>rule.id===technical.id);
      const progress=JSON.parse(current.configuration.technicalState).symbols[symbol].through;
      const writes=requests.filter(row=>row.method==='PUT').length;failPause=true;
      document.querySelector('.technical-background button').click();await waitFor(()=>!push.webPushBusy.value&&!!push.webPushError.value);
      await push.syncWebPush();await waitFor(()=>!push.webPushTechnicalEnabled.value);
      const data=await researchApi.getWorkbench(50,1),final=data.alerts.find(rule=>rule.id===technical.id);
      const remaining=(await push.backgroundTechnicalVersions()).size;
      app.unmount();window.fetch=nativeFetch;
      return {firstKinds:first.map(rule=>rule.kind),hint,source:JSON.parse(uploaded.technical).source,owned,skipped,progress,error:current.configuration.technicalError,
        count:data.events.filter(event=>event.payload?.metric==='chart_technical').length,final:JSON.parse(final.configuration.technicalState).symbols[symbol].through,expected:through+240000,remaining,stopped,rearmed:requests.filter(row=>row.method==='PUT').length!==writes,pushError:push.webPushError.value};
    `)
    assert.deepEqual(result.firstKinds,['price']);assert.ok(result.hint.includes('脚本'));assert.ok(result.hint.includes('依赖'))
    assert.ok(result.source.includes('Saved script'));assert.equal(result.owned,true);assert.equal(result.skipped,0)
    assert.ok(result.error.includes('Source gap'));assert.equal(result.count,2);assert.ok(result.progress<result.final)
    assert.equal(result.final,result.expected);assert.equal(result.remaining,0);assert.equal(result.stopped,true);assert.equal(result.rearmed,false);assert.equal(result.pushError,'')
  }finally{await page.close()}
})
