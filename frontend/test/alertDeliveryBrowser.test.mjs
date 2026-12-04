import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'

let session
after(async()=>{await session?.close()})
const options={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER||process.env.OPENTRADING_TEST_COLLECT==='1'}

test('remote channel settings verify email without notification permission and expose failed deliveries for retry',options,async()=>{
  session??=await browserSession();const page=await session.page(await session.context())
  try{
    const scenario=async()=>{
      const {createApp,h,ref,nextTick}=await import('/test/helpers/vuePage.ts')
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN'
      const {cw}=await import('/src/modules/chartWorkspace/locale.ts')
      const push=await import('/src/modules/research/webPush.ts')
      const {researchApi}=await import('/src/modules/research/api.ts')
      const Channels=(await import('/src/components/chartWorkspace/AlertRemoteChannels.vue')).default
      const History=(await import('/src/components/chartWorkspace/AlertDeliveryHistory.vue')).default
      let state,permission=0,verification=0,retries=0;const requests=[]
      window.Notification=class{static permission='denied';static requestPermission=async()=>{permission++;throw Error('Unexpected permission request')}}
      const failed={id:'a'.repeat(32),eventId:'first',ruleId:'saved-rule',channel:'webhook',status:'failed',attempts:4,error:'HTTP 500',createdAt:2000,updatedAt:2000,title:'Price alert'}
      const sent={...failed,id:'b'.repeat(32),eventId:'second',channel:'email',status:'sent',error:'',createdAt:1000}
      const nativeFetch=window.fetch
      window.fetch=async(url,init={})=>{
        if(!String(url).includes('/push/'))return nativeFetch(url,init)
        const pathname=new URL(url,location.origin).pathname,method=init.method??'GET',body=init.body?JSON.parse(init.body):undefined
        requests.push({pathname,method,body});const json=(value,status=200)=>new Response(JSON.stringify(value),{status})
        if(pathname.endsWith('/options'))return json({publicKey:'unused',technical:true,emailConfigured:true,emailVerification:true,maxRules:100})
        if(pathname.endsWith('/email-verifications/confirm')){if(body.code!=='123456')throw Error('Wrong code');state.verifiedEmails=['reader@example.test'];return json(state)}
        if(pathname.endsWith('/email-verifications')){verification++;return json({id:'challenge',email:body.email,expiresAt:Date.now()+600000,retryAfter:60})}
        if(pathname.endsWith('/retry')){retries++;return json({...failed,status:'pending',error:''})}
        if(pathname.endsWith('/deliveries'))return json(new URL(url,location.origin).searchParams.has('before')?{items:[sent],nextCursor:null}:{items:[failed],nextCursor:'next-page'})
        if(method==='GET')return state?json(state):json({detail:'missing'},404)
        state={revision:(state?.revision??0)+1,enabled:true,pushActive:false,rules:body.rules.map(rule=>({...rule,enabled:true,technicalErrors:'{}'})),events:[],verifiedEmails:state?.verifiedEmails??[],deliveries:[]}
        return json(state)
      }
      const wait=async check=>{const until=performance.now()+8000;while(!check()){if(performance.now()>until)throw Error('UI did not settle: '+push.webPushError.value);await new Promise(resolve=>setTimeout(resolve,10))}}
      const model=ref(''),app=createApp({render:()=>h('div',[h('form',{onSubmit:event=>event.preventDefault()},[h(Channels,{modelValue:model.value,'onUpdate:modelValue':value=>model.value=value})]),h(History)])}).use(i18n)
      app.mount(document.querySelector('#app'));await wait(()=>push.notificationOptions.value?.emailConfigured)
      const form=document.querySelector('form'),toggles=()=>form.querySelectorAll('.remote-toggles input')
      const fill=async(element,value)=>{element.value=value;element.dispatchEvent(new Event('input',{bubbles:true}));await nextTick()}
      const click=label=>{const button=[...document.querySelectorAll('button')].find(item=>item.textContent===cw(label));if(!button)throw Error('Missing '+label);button.click()}
      toggles()[0].click();await nextTick();await fill(form.querySelector('input[type=email]'),'reader@example.test')
      const blocked=!form.checkValidity();click('remoteSendCode');await wait(()=>form.querySelector('.remote-verification input'))
      await fill(form.querySelector('.remote-verification input'),'123456');click('remoteVerify')
      await wait(()=>push.verifiedEmails.value.includes('reader@example.test'));await nextTick()
      const verified=form.checkValidity()
      toggles()[1].click();await nextTick();await fill(form.querySelector('input[type=url]'),'https://receiver.example.test/hook')
      await fill(form.querySelector('details textarea'),'42');const invalidHeaders=!form.checkValidity()
      toggles()[1].click();await nextTick();const removed=!JSON.parse(model.value).webhook&&form.checkValidity()
      toggles()[1].click();await nextTick();await fill(form.querySelector('details textarea'),'{"Authorization":"Bearer browser-fixture"}')
      await fill(form.querySelector('input[type=password]'),'browser-fixture')
      await fill(form.querySelector('textarea'),'{"ticker":"{{ticker}}","price":{{close}}}')
      const binding=await push.prepareRemoteDelivery(model.value,false)
      await researchApi.createAlert({symbol:'BTC',name:'Remote price',metric:'price',operator:'gte',threshold:100,enabled:true,cooldownMinutes:1,notificationChannels:['in_app','email','webhook'],configuration:{chartSymbolId:'binance:spot:BTCUSDT',once:false,...binding}})
      await push.syncWebPush();if(push.webPushError.value)throw Error(push.webPushError.value)
      const upload=requests.filter(row=>row.method==='PUT').at(-1).body
      const history=document.querySelector('.delivery-history');history.open=true;await wait(()=>history.querySelectorAll('article').length===1)
      click('remoteMore');await wait(()=>history.querySelectorAll('article').length===2);click('retry')
      await wait(()=>retries===1&&history.textContent.includes(cw('remoteStatus_pending')))
      const result={permission,verification,blocked,verified,invalidHeaders,removed,upload,history:history.textContent,retries,enabled:push.backgroundMonitoringEnabled.value,os:push.webPushEnabled.value}
      app.unmount();return result
    }
    const result=await page.evaluate('return ('+scenario.toString()+')()')
    assert.equal(result.permission,0);assert.equal(result.verification,1);assert.equal(result.blocked,true);assert.equal(result.verified,true)
    assert.equal(result.invalidHeaders,true);assert.equal(result.removed,true);assert.equal(result.enabled,true);assert.equal(result.os,false)
    assert.equal(result.upload.subscription,null);assert.equal(result.upload.rules.length,1);assert.equal(result.upload.rules[0].push,false)
    assert.equal(result.upload.rules[0].remote.email,'reader@example.test');assert.equal(result.upload.rules[0].remote.webhook.headers.Authorization,'Bearer browser-fixture')
    assert.equal(result.retries,1);assert.ok(result.history.includes('等待发送'));assert.ok(result.history.includes('已发送'))
  }finally{await page.close()}
})

test('concurrent edits reach the background monitor and disabling OS push preserves price and technical webhooks',options,async()=>{
  session??=await browserSession();const page=await session.page(await session.context())
  try{
    const scenario=async()=>{
      const push=await import('/src/modules/research/webPush.ts'),{researchApi}=await import('/src/modules/research/api.ts')
      let state,permission=0,unsubscribed=0,subscribed=false,block=false,blocked=false,release;const requests=[]
      const publicKey=btoa(String.fromCharCode(4,...Array(64).fill(1))).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_')
      const subscription={toJSON:()=>({endpoint:'https://fcm.googleapis.com/fcm/send/remote-fixture',keys:{p256dh:publicKey,auth:'AAAAAAAAAAAAAAAAAAAAAA'}}),unsubscribe:async()=>{unsubscribed++;subscribed=false;return true}}
      const registration={pushManager:{getSubscription:async()=>subscribed?subscription:null,subscribe:async()=>{subscribed=true;return subscription}}}
      Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:{register:async()=>registration,ready:Promise.resolve(registration),getRegistration:async()=>registration}})
      window.PushManager=class{};window.Notification=class{static permission='granted';static requestPermission=async()=>{permission++;return 'granted'}}
      const nativeFetch=window.fetch
      window.fetch=async(url,init={})=>{
        if(!String(url).includes('/push/'))return nativeFetch(url,init)
        const method=init.method??'GET',body=init.body?JSON.parse(init.body):undefined
        requests.push({method,body});const json=(value,status=200)=>new Response(JSON.stringify(value),{status})
        if(String(url).endsWith('/options'))return json({publicKey,technical:true,emailConfigured:false,emailVerification:false})
        if(method==='GET')return state?json(state):json({detail:'missing'},404)
        if(method==='POST'){state={...state,enabled:false,revision:state.revision+1};return json(state)}
        if(method==='DELETE')throw Error('Remote rules must remain registered')
        if(block){block=false;blocked=true;await new Promise(resolve=>{release=resolve})}
        state={revision:(state?.revision??0)+1,enabled:true,pushActive:!!body.subscription,rules:body.rules.map(rule=>({...rule,enabled:true,technicalErrors:'{}'})),events:[],verifiedEmails:[],deliveries:[]}
        return json(state)
      }
      const binding=await push.prepareRemoteDelivery('{"webhook":{"url":"https://receiver.example.test/hook"}}',true)
      const command={symbol:'TEST',name:'Remote price',metric:'price',operator:'gte',threshold:100,enabled:true,cooldownMinutes:1,notificationChannels:['in_app','windows','webhook'],configuration:{chartSymbolId:'binance:spot:TESTUSDT',once:false,...binding}}
      const price=await researchApi.createAlert(command)
      const start=Math.floor(Date.now()/60000)*60000-3600000,through=start+180000,symbol='binance:spot:TESTUSDT'
      const spec={version:1,kind:'conditions',combine:'all',engine:'0.9.34/opentrading-25',conditions:[{left:'close',operator:'gt',right:'number',value:100}],timeframe:'1m',symbols:[symbol],seeds:{[symbol]:{start,through}}}
      const technical=await researchApi.createAlert({...command,name:'Remote technical',metric:'chart_technical',threshold:1,configuration:{...command.configuration,technical:JSON.stringify(spec)}})
      await push.enableWebPush();if(push.webPushError.value)throw Error(push.webPushError.value)
      const technicalOwned=(await push.backgroundTechnicalVersions()).has(technical.id)
      block=true;const first=push.syncWebPush()
      const until=performance.now()+8000;while(!blocked){if(performance.now()>until)throw Error('Sync did not start');await new Promise(resolve=>setTimeout(resolve,10))}
      await researchApi.updateAlert(price.id,{...command,threshold:120,expectedVersion:price.version})
      const second=push.syncWebPush();release();await Promise.all([first,second])
      const edited=requests.filter(row=>row.method==='PUT').at(-1).body.rules.find(rule=>rule.id===price.id).threshold
      await push.disableWebPush();if(push.webPushError.value)throw Error(push.webPushError.value)
      return {edited,technicalOwned,permission,unsubscribed,os:push.webPushEnabled.value,enabled:push.backgroundMonitoringEnabled.value,last:requests.filter(row=>row.method==='PUT').at(-1).body}
    }
    const result=await page.evaluate('return ('+scenario.toString()+')()')
    assert.equal(result.edited,120);assert.equal(result.technicalOwned,true);assert.equal(result.permission,1);assert.equal(result.unsubscribed,1)
    assert.equal(result.os,false);assert.equal(result.enabled,true);assert.equal(result.last.subscription,null);assert.equal(result.last.rules.length,2)
    assert.ok(result.last.rules.every(rule=>rule.push===false&&rule.remote.webhook));assert.ok(result.last.rules.some(rule=>rule.kind==='technical'))
  }finally{await page.close()}
})
