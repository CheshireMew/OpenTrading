import { parseAlertState } from './alertState'
import { ref, watch } from 'vue'
import { PUBLIC_SITE } from '@/app/publicSite'
import { ApiRequestError } from '@/api/request'
import { request } from '@/api/workspaceRequest'
import type { PushDeviceState, PushOptions, PushPriceRule, PushTechnicalRule,AlertRemoteDelivery,AlertDeliveryState,AlertDeliveryPage,EmailVerificationState } from '@/modules/chartWorkspace/generatedContracts'
import { idbValue, personalTransaction } from '@/modules/personal/browserDatabase'
import { researchAll, researchGet, researchObjectStore, researchPut, researchTransaction } from '@/modules/personal/browserResearchStore'
import { researchApi } from './api'
import type { ResearchAlertResponse } from './contracts'

const KEY = 'web-push-device'
type PushRule=PushPriceRule|PushTechnicalRule
type Device = { id: string; token: string; enabled: boolean; pushEnabled?:boolean; stopping?:boolean; includeTechnical?:boolean; revision: number; publicKey: string; rules: PushRule[] }
export const webPushEnabled = ref(false), webPushTechnicalEnabled=ref(false), webPushBusy = ref(false), webPushError = ref('')
export const backgroundMonitoringEnabled=ref(false),notificationOptions=ref<PushOptions>(),verifiedEmails=ref<string[]>([]),remoteDeliveries=ref<AlertDeliveryState[]>([])
let activeDevice:Device|undefined
const status=(device:Device|undefined)=>{activeDevice=device;backgroundMonitoringEnabled.value=!!device?.enabled;webPushEnabled.value=!!device?.enabled&&device.pushEnabled!==false;webPushTechnicalEnabled.value=webPushEnabled.value&&!!device?.includeTechnical}
const newDevice=():Device=>({id:crypto.randomUUID(),token:Array.from(crypto.getRandomValues(new Uint8Array(32)),byte=>byte.toString(16).padStart(2,'0')).join(''),enabled:false,pushEnabled:false,revision:0,publicKey:'',rules:[]})
let syncRequest: Promise<void> | undefined, lastSync = 0,syncAgain=false
const read = () => personalTransaction(['metadata'],'readonly',tx => idbValue<Device | undefined>(tx.objectStore('metadata').get(KEY)))
const save = (device: Device) => personalTransaction(['metadata'],'readwrite',tx => idbValue(tx.objectStore('metadata').put(device,KEY)))
const supported = () => typeof window !== 'undefined' && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
const publicBytes = (key: string) => Uint8Array.from(atob(key.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-key.length%4)%4)),c => c.charCodeAt(0))
async function exclusive<T>(action: () => Promise<T>): Promise<T> {
  // Capture the browser cursor only after its current evaluation has committed.
  if (navigator.locks) return await navigator.locks.request('opentrading:web-push',()=>navigator.locks.request('opentrading:technical-alert-evaluation',()=>action()))
  return await action()
}
const path = (device: Device) => '/push/devices/'+encodeURIComponent(device.id)
const auth = (device: Device) => ({Authorization:'Bearer '+device.token})
export const backgroundPushOwnsNotification = () => webPushEnabled.value && !webPushError.value && Date.now()-lastSync < 90_000
export const backgroundPushOwnsTechnicalNotification=(id:string,version:number)=>backgroundPushOwnsNotification()&&!!activeDevice?.includeTechnical&&activeDevice.rules.some(rule=>rule.kind==='technical'&&rule.push!==false&&rule.id===id&&rule.version===version)
export async function backgroundTechnicalVersions(){
  const device=await read()
  return new Map(PUBLIC_SITE&&device?.enabled?device.rules.filter(rule=>rule.kind==='technical').map(rule=>[rule.id,rule.version] as const):[])
}

/** Import only this device's events. An edited alert keeps its newer version. */
export async function reconcilePushState(state: PushDeviceState) {
  verifiedEmails.value=state.verifiedEmails??[];remoteDeliveries.value=state.deliveries??[]
  if (!PUBLIC_SITE) return
  await researchTransaction('readwrite',async tx => {
    for (const rule of state.rules) {
      const local = await researchGet(tx,'alerts',rule.id)
      if(local?.version!==rule.version)continue
      if(!rule.enabled&&rule.lastTriggeredAt!=null&&(local.configuration?.once??true)){researchObjectStore(tx,'alerts').delete(local.id);continue}
      if(rule.kind==='price'&&local.configuration?.chartSymbolId){
        const errors=parseAlertState(rule.technicalErrors)
        const message=Object.entries(errors).map(([symbol,detail])=>symbol+': '+detail).join('\n')
        if((local.configuration.technicalError??'')!==message){
          local.configuration={...local.configuration,technicalError:message,technicalErrors:JSON.stringify(errors)}
          await researchPut(tx,'alerts',local)
        }
      }
      if(rule.kind==='technical'&&local.configuration?.technical){
        const remote=parseAlertState(rule.technicalState),current=parseAlertState(local.configuration.technicalState)
        const progress=current.version===local.version?current:{version:local.version,symbols:{}}
        progress.symbols??={}
        if(remote.version===local.version)for(const [symbol,value] of Object.entries(remote.symbols??{}) as [string,Record<string,any>][]){
          if(value.through>(progress.symbols[symbol]?.through??-Infinity))progress.symbols[symbol]=value
        }
        const errors=parseAlertState(rule.technicalErrors)
        local.configuration={...local.configuration,technicalState:JSON.stringify(progress),technicalErrors:JSON.stringify(errors),technicalError:Object.entries(errors).map(([symbol,message])=>symbol+': '+message).join('\n')}
        if(rule.lastTriggeredAt!=null&&rule.lastTriggeredAt>(Date.parse(local.lastTriggeredAt??'')||0))local.lastTriggeredAt=new Date(rule.lastTriggeredAt).toISOString()
        if(!rule.enabled&&local.configuration.expiresAt&&Date.parse(String(local.configuration.expiresAt))<=Date.now())local.enabled=false
        await researchPut(tx,'alerts',local)
      }
    }
    for (const event of state.events) {
      const identity = 'push:'+event.id
      if (await researchGet(tx,'events',identity)) continue
      const prior = (await researchAll(tx,'events','entity',event.ruleId)).find(row => row.kind === 'alert_triggered' && row.payload?.ruleVersion === event.ruleVersion &&
        (event.kind==='technical'?row.symbol===event.symbol&&(row.payload?.sourceEvent as Record<string,unknown>|undefined)?.id===event.sourceEvent?.id:event.once || Math.abs(Date.parse(row.occurredAt)-event.time) < 10000))
      if (prior) continue
      const at = new Date(event.time).toISOString()
      await researchPut(tx,'events',{id:identity,entityType:'alert',entityId:event.ruleId,symbol:event.symbol,kind:'alert_triggered',title:event.title,body:event.body,
        payload:{value:event.price??null,ruleVersion:event.ruleVersion,notificationChannels:['in_app'],chartSymbolId:event.symbol,push:true,
          ...(event.kind==='technical'?{metric:'chart_technical',timeframe:event.timeframe??null,technicalType:event.technicalType??null,sourceEvent:event.sourceEvent??null}:{})},occurredAt:at,createdAt:at,acknowledgedAt:null})
    }
  })
  window.dispatchEvent(new CustomEvent('opentrading:alerts-changed',{detail:{source:'background-sync'}}))
}

function remoteFor(rule:ResearchAlertResponse,device:Device):AlertRemoteDelivery|null{
  if(!PUBLIC_SITE&&rule.configuration?.deliveryDevice!==device.id)return null
  const value=parseAlertState(rule.configuration?.delivery),remote:AlertRemoteDelivery={}
  if(rule.notificationChannels?.includes('email')&&typeof value.email==='string')remote.email=value.email
  if(rule.notificationChannels?.includes('webhook')&&value.webhook)remote.webhook=value.webhook
  return remote.email||remote.webhook?remote:null
}
function destinations(rule:ResearchAlertResponse,device:Device,technical=false){
  return {push:device.pushEnabled!==false&&(!technical||!!device.includeTechnical)&&!!rule.notificationChannels?.includes('windows'),remote:remoteFor(rule,device)}
}
function priceRules(alerts: ResearchAlertResponse[],device:Device): PushPriceRule[] {
  return alerts.filter(rule => rule.enabled && !rule.archivedAt && rule.metric === 'price' && typeof rule.configuration?.chartSymbolId === 'string').map(rule => ({
    kind:'price' as const,id:rule.id,version:rule.version,symbol:String(rule.configuration!.chartSymbolId),name:rule.name,operator:rule.operator as PushPriceRule['operator'],threshold:rule.threshold,
    once:rule.configuration?.once !== false,cooldownMinutes:rule.cooldownMinutes,initialPrice:rule.lastValue ?? (Number(rule.configuration?.initialPrice) || null),
    expiresAt:rule.configuration?.expiresAt?Date.parse(String(rule.configuration.expiresAt)):null,
    ...destinations(rule,device),local:!PUBLIC_SITE&&!!remoteFor(rule,device),
  })).filter(rule=>rule.push||!!rule.remote)
}

function technicalRules(alerts:ResearchAlertResponse[],device:Device):PushTechnicalRule[]{
  return alerts.filter(rule=>rule.enabled&&!rule.archivedAt&&rule.configuration?.technical&&typeof rule.configuration.chartSymbolId==='string').map(rule=>({
    kind:'technical' as const,id:rule.id,version:rule.version,symbol:String(rule.configuration!.chartSymbolId),name:rule.name.slice(0,200),technical:String(rule.configuration!.technical),technicalState:String(rule.configuration!.technicalState??'{}'),
    once:rule.configuration?.once!==false,cooldownMinutes:rule.cooldownMinutes,expiresAt:rule.configuration?.expiresAt?Date.parse(String(rule.configuration.expiresAt)):null,
    ...destinations(rule,device,true),local:!PUBLIC_SITE&&!!remoteFor(rule,device),
  })).filter(rule=>rule.push||!!rule.remote)
}

export async function loadNotificationOptions(){
  const options=await request<PushOptions>('/push/options');notificationOptions.value=options
  const device=await read()
  if(device)try{await reconcilePushState(await request<PushDeviceState>(path(device),{headers:auth(device)}))}
  catch(cause){if(!(cause instanceof ApiRequestError&&cause.status===404))throw cause}
  return options
}

async function ensureDevice(){
  let device=await read()
  if(!device){device=newDevice();await save(device)}
  let state:PushDeviceState
  try{state=await request<PushDeviceState>(path(device),{headers:auth(device)})}
  catch(cause){if(!(cause instanceof ApiRequestError&&cause.status===404))throw cause;state=await request<PushDeviceState>(path(device),{method:'PUT',headers:auth(device),body:JSON.stringify({expectedRevision:0,subscription:null,rules:[]})})}
  device={...device,revision:state.revision};await save(device);await reconcilePushState(state)
  return device
}

export async function prepareRemoteDelivery(configuration:string,windows=false,technical=false){
  const remote=parseAlertState(configuration)
  if(!remote.email&&!remote.webhook)return {}
  return await exclusive(async()=>{
    const options=await loadNotificationOptions(),device=await ensureDevice()
    if(remote.email&&!options.emailConfigured)throw Error('remoteMailNotConfigured')
    if(remote.email&&options.emailVerification&&!verifiedEmails.value.includes(remote.email))throw Error('remoteVerifyRequired')
    return {delivery:configuration,deliveryDevice:device.id,deliveryPush:device.enabled&&device.pushEnabled!==false&&windows&&(!technical||!!device.includeTechnical)}
  })
}

export async function requestEmailVerification(email:string){
  return await exclusive(async()=>{const device=await ensureDevice();return request<EmailVerificationState>(path(device)+'/email-verifications',{method:'POST',headers:auth(device),body:JSON.stringify({email})})})
}
export async function confirmEmailVerification(id:string,code:string){
  return await exclusive(async()=>{const device=await ensureDevice();const state=await request<PushDeviceState>(path(device)+'/email-verifications/confirm',{method:'POST',headers:auth(device),body:JSON.stringify({id,code})});await reconcilePushState(state)})
}
export async function alertDeliveryPage(ruleId?:string,before?:string){
  const device=await read();if(!device)return {items:[],nextCursor:null} as AlertDeliveryPage
  const query=new URLSearchParams();if(ruleId)query.set('ruleId',ruleId);if(before)query.set('before',before)
  return request<AlertDeliveryPage>(path(device)+'/deliveries?'+query,{headers:auth(device)})
}
export async function retryAlertDelivery(id:string){
  const device=await read();if(!device)throw Error('remoteDeviceMissing')
  return request<AlertDeliveryState>(path(device)+'/deliveries/'+encodeURIComponent(id)+'/retry',{method:'POST',headers:auth(device)})
}

async function synchronize() {
  let device = await read()
  if(device?.stopping){await stopDevice(device);return}
  const initial=(await researchApi.getWorkbench(1,1)).alerts??[]
  const candidate=device??newDevice()
  const hasRemote=initial.some(rule=>rule.enabled&&!rule.archivedAt&&!!remoteFor(rule,candidate))
  if(!device?.enabled&&!hasRemote){status(device);return}
  if(!device)device=candidate
  if(hasRemote&&!device.enabled){device={...device,enabled:true};await save(device)}
  status(device)
  const options = await request<PushOptions>('/push/options')
  notificationOptions.value=options
  if(device.includeTechnical&&options.technical===false)throw new Error('pushTechnicalUnavailable')
  let state: PushDeviceState | undefined
  try { state=await request<PushDeviceState>(path(device),{headers:auth(device)}) }
  catch (cause) { if (!(cause instanceof ApiRequestError && cause.status === 404)) throw cause }
  let subscription:PushSubscription|null=null
  if(device.pushEnabled!==false){
    if(!supported()||Notification.permission!=='granted')throw Error('pushPermissionRequired')
    const registration=await navigator.serviceWorker.register('/web-push-sw.js',{scope:'/'});await navigator.serviceWorker.ready
    subscription=await registration.pushManager.getSubscription()
    if(subscription&&(options.publicKey!==device.publicKey||state?.enabled===false||state?.pushActive===false)){await subscription.unsubscribe();subscription=null}
    subscription??=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:publicBytes(options.publicKey)})
  }
  device={...device,publicKey:options.publicKey,revision:state?.revision??0}
  if (state) await reconcilePushState(state)
  for (let page=0;page<5;page++) {
    const alerts = (await researchApi.getWorkbench(1,1)).alerts ?? []
    const rules:PushRule[] = [...priceRules(alerts,device),...technicalRules(alerts,device)]
    if (rules.length > (options.maxRules??100)) throw new Error('pushTooManyRules')
    const body=JSON.stringify({expectedRevision:device.revision,subscription:subscription?.toJSON()??null,rules,acknowledged:state?.events.map(event=>event.id)??[]})
    if(new TextEncoder().encode(body).length>(options.maxPayloadBytes??8*1024*1024))throw new Error('pushPayloadTooLarge')
    const next: PushDeviceState = await request<PushDeviceState>(path(device),{method:'PUT',headers:auth(device),body})
    device={...device,revision:next.revision,rules};await save(device)
    status(device)
    await reconcilePushState(next);state=next
    if (!next.events.length) break
  }
  lastSync=Date.now();webPushError.value=''
}

export async function syncWebPush() {
  if (syncRequest) {syncAgain=true;return syncRequest}
  syncRequest=exclusive(async()=>{do{syncAgain=false;await synchronize()}while(syncAgain)}).catch(cause=>{webPushError.value=cause instanceof Error?cause.message:String(cause)}).finally(()=>{syncRequest=undefined})
  return syncRequest
}

export async function enableWebPush(includeTechnical=false) {
  if (webPushBusy.value) return
  webPushBusy.value=true;webPushError.value=''
  // Request permission directly from the user's button gesture.
  const permission = supported() ? Notification.requestPermission() : Promise.resolve('unsupported')
  try {
    if (await permission !== 'granted') throw new Error('pushPermissionRequired')
    await exclusive(async()=>{
      let device=await read()
      if(device?.stopping){await stopDevice(device);device=await read()}
      device??=newDevice()
      const next={...device,enabled:true,pushEnabled:true,stopping:false,includeTechnical:includeTechnical||device.includeTechnical}
      await save(next);status(next)
    })
    await syncWebPush()
  } catch (cause) { webPushError.value=cause instanceof Error?cause.message:String(cause) }
  finally { webPushBusy.value=false }
}
export const enableTechnicalWebPush=()=>enableWebPush(true)

async function stopDevice(device:Device){
  // Pause and snapshot happen in one server transaction. The persisted stopping
  // intent prevents a failed handoff from being rearmed by the next sync timer.
  try{
    const stopped=await request<PushDeviceState>(path(device)+'/pause',{method:'POST',headers:auth(device)})
    await reconcilePushState(stopped)
  }catch(cause){if(!(cause instanceof ApiRequestError&&cause.status===404))throw cause}
  const registration=await navigator.serviceWorker?.getRegistration('/web-push-sw.js')
  await (await registration?.pushManager.getSubscription())?.unsubscribe()
  const alerts=(await researchApi.getWorkbench(1,1)).alerts??[]
  if(alerts.some(rule=>rule.enabled&&!rule.archivedAt&&!!remoteFor(rule,device))){
    const next={...device,enabled:true,pushEnabled:false,stopping:false,includeTechnical:false}
    await save(next);status(next);await synchronize();return
  }
  try{await request(path(device),{method:'DELETE',headers:auth(device)})}
  catch(cause){if(!(cause instanceof ApiRequestError&&cause.status===404))throw cause}
  const stopped={...newDevice(),enabled:false,stopping:false,includeTechnical:false}
  await save(stopped);status(stopped);lastSync=Date.now();webPushError.value=''
}

export async function disableWebPush() {
  if (webPushBusy.value) return
  webPushBusy.value=true;webPushError.value=''
  try {
    await syncRequest
    await exclusive(async()=>{
      const device=await read();if (!device)return
      const stopping={...device,stopping:true};await save(stopping);status(stopping)
      await stopDevice(stopping)
    })
  } catch (cause) { webPushError.value=cause instanceof Error?cause.message:String(cause) }
  finally { webPushBusy.value=false }
}

export function startWebPush(received: () => void) {
  let stopped=false
  const check=()=>{if (!stopped) void syncWebPush().then(received)}
  const message=(event: MessageEvent)=>{if (event.data?.type==='opentrading:push')check()}
  const rules=(event:Event)=>{if((event as CustomEvent).detail?.source!=='background-sync')check()}
  void read().then(device=>{if(stopped)return;status(device);if(device?.enabled)lastSync=Date.now();check()}).catch(()=>{})
  const stopMonitoring = watch(backgroundMonitoringEnabled, (enabled, _, onCleanup) => {
    if (!enabled) return
    const timer = window.setInterval(check, 30_000)
    onCleanup(() => window.clearInterval(timer))
  }, { immediate: true, flush: 'sync' })
  navigator.serviceWorker?.addEventListener('message',message)
  window.addEventListener('opentrading:alerts-changed',rules);window.addEventListener('online',rules)
  return ()=>{stopped=true;stopMonitoring();navigator.serviceWorker?.removeEventListener('message',message);window.removeEventListener('opentrading:alerts-changed',rules);window.removeEventListener('online',rules)}
}
