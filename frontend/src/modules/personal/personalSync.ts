import {ref} from 'vue'
import {syncRequest as request} from './personalSyncTransport'
import {ApiRequestError} from '@/api/request'
import {cw} from '@/i18n/workspace'
import type {PersonalSyncState,PersonalSyncBlob,PersonalSyncLimits} from '@/modules/chartWorkspace/generatedContracts'
import {idbValue,personalTransaction} from './browserDatabase'
import {SYNC_CONFIG_KEY,SYNC_BASE_PREFIX,SYNC_PENDING_PREFIX,readSyncConfiguration,captureSyncData,applySyncData,acknowledgeUnchanged,
  syncForkKey,forkSyncValue,validateSyncData,type PersonalSyncConfiguration} from './personalSyncData'
import {createSyncConnection,parseSyncConnection,syncConnectionCode,syncKeys,openSyncManifest,sealSyncManifest,
  packSyncObject,unpackSyncObject,syncValueHash,canonicalSyncValue,type SyncManifest} from './personalSyncCrypto'
import {mergeSyncObjects,type SyncHashes} from './personalSyncMerge'
import {cachedSyncObject,markSyncChunkUploaded,resetSyncChunkProgress,clearSyncCache,type CachedSyncObject,type CachedSyncChunk} from './personalSyncCache'

export const personalSyncConnection=ref<PersonalSyncConfiguration>(),personalSyncBusy=ref(false),personalSyncError=ref('')
export const personalSyncConflicts=ref(0)
let running:Promise<void>|undefined,again=false,controller:AbortController|undefined,timer:ReturnType<typeof setInterval>|undefined
let channel:BroadcastChannel|undefined,stopListeners:(()=>void)|undefined
const path=(vault:string)=>'/sync/vaults/'+vault
async function lock<T>(work:()=>Promise<T>):Promise<T>{
  if(navigator.locks)return await navigator.locks.request('opentrading:personal-sync',()=>work())
  return await work()
}
const errorText=(cause:unknown)=>cause instanceof ApiRequestError&&cause.status===404?cw('syncMissing'):cause instanceof Error&&cause.message.startsWith('sync')?cw(cause.message):cause instanceof Error?cause.message:String(cause)
export async function refreshPersonalSyncStatus(){personalSyncConnection.value=await readSyncConfiguration()}

async function deviceId(){
  return personalTransaction(['metadata'],'readwrite',async tx=>{
    const store=tx.objectStore('metadata'),saved=await idbValue<string|undefined>(store.get('personal-sync-device'))
    if(saved)return saved
    const created=crypto.randomUUID();store.put(created,'personal-sync-device');return created
  })
}

export async function connectPersonalSync(code?:string){
  if(await readSyncConfiguration())throw Error(cw('syncAlreadyConnected'))
  const connection=code?parseSyncConnection(code):createSyncConnection(),keys=await syncKeys(connection)
  const state=await request<PersonalSyncState>(path(connection.vault),{method:code?'GET':'POST',headers:{Authorization:'Bearer '+keys.authorization}})
  await openSyncManifest(keys,state.manifest)
  const configuration:PersonalSyncConfiguration={...connection,device:await deviceId(),session:crypto.randomUUID(),lastAt:0,revision:state.revision,bytesUsed:state.bytesUsed}
  await personalTransaction(['metadata'],'readwrite',async tx=>{
    const store=tx.objectStore('metadata')
    if(await idbValue(store.get(SYNC_CONFIG_KEY)))throw Error(cw('syncAlreadyConnected'))
    store.put(configuration,SYNC_CONFIG_KEY)
  })
  personalSyncConnection.value=configuration;personalSyncError.value='';startPersonalSync()
  channel?.postMessage({type:'connection'});await syncPersonalData()
}

export async function personalSyncCode(){
  const configuration=await readSyncConfiguration()
  if(!configuration)throw Error(cw('syncMissing'))
  return syncConnectionCode(configuration)
}
export async function disconnectPersonalSync(expected?:PersonalSyncConfiguration){
  const target=expected??await readSyncConfiguration()
  if(!target){await refreshPersonalSyncStatus();return}
  controller?.abort();await running
  await lock(async()=>{
    const keepCache=await personalTransaction(['metadata'],'readwrite',async tx=>{
      const store=tx.objectStore('metadata'),current=await idbValue<PersonalSyncConfiguration|undefined>(store.get(SYNC_CONFIG_KEY))
      if(current?.vault===target.vault&&current.secret===target.secret&&current.session===target.session){store.delete(SYNC_CONFIG_KEY);return false}
      return current?.vault===target.vault
    })
    if(!keepCache)await clearSyncCache(target.vault)
  })
  await refreshPersonalSyncStatus();personalSyncError.value='';personalSyncConflicts.value=0
  channel?.postMessage({type:'connection'})
}
export async function deletePersonalSyncSpace(){
  controller?.abort();await running
  const configuration=await readSyncConfiguration();if(!configuration)return
  const keys=await syncKeys(configuration),headers={Authorization:'Bearer '+keys.authorization}
  try{
    const state=await request<PersonalSyncState>(path(configuration.vault),{headers})
    await request(path(configuration.vault)+'?expectedRevision='+state.revision,{method:'DELETE',headers})
  }catch(cause){if(!(cause instanceof ApiRequestError&&cause.status===404))throw cause}
  await disconnectPersonalSync(configuration)
}

function remapLayout(value:any,source:'local'|'remote',conflicts:{original:string;copy:string}[],choices:Record<string,{source:string}>){
  const remap:Record<string,string>={}
  for(const conflict of conflicts)if(choices[conflict.copy]?.source===source&&conflict.original.startsWith('doc/')){
    const original=conflict.original.split('/'),copy=conflict.copy.split('/')
    remap[original[1]+':'+decodeURIComponent(original[2]!)]=decodeURIComponent(copy[2]!)
  }
  const data=value.data
  if(typeof data.watchlistId==='string')data.watchlistId=remap['watchlists:'+data.watchlistId]??data.watchlistId
  if(Array.isArray(data.favoriteIndicators))data.favoriteIndicators=data.favoriteIndicators.map((id:any)=>typeof id==='string'&&id.startsWith('script:')&&remap['scripts:'+id.slice(7)]?'script:'+remap['scripts:'+id.slice(7)]:id)
  for(const chart of data.state?.charts??[]){
    const scripts=chart.ext?.['opentrading.pine']
    if(Array.isArray(scripts))for(const script of scripts)if(remap['scripts:'+script.scriptId]){script.scriptId=remap['scripts:'+script.scriptId];script.version=1}
  }
}

async function flushOpenEditors(){
  const waits:Promise<unknown>[]=[]
  window.dispatchEvent(new CustomEvent('opentrading:sync-flush',{detail:{waitUntil:(promise:Promise<unknown>)=>waits.push(promise)}}))
  await Promise.all(waits)
}

async function synchronize(signal:AbortSignal){
  const configuration=await readSyncConfiguration();personalSyncConnection.value=configuration
  if(!configuration)return
  if(navigator.onLine===false)throw Error('syncOffline')
  const keys=await syncKeys(configuration),headers={Authorization:'Bearer '+keys.authorization}
  const options={headers,signal},vault=path(configuration.vault)
  let limits:PersonalSyncLimits|undefined
  const packedCache=new Map<string,CachedSyncObject>()
  for(let attempt=0;attempt<3;attempt++){
    await flushOpenEditors()
    const state=await request<PersonalSyncState>(vault,options),remote=await openSyncManifest(keys,state.manifest)
    if(await acknowledgeUnchanged(configuration,state.revision)){
      await refreshPersonalSyncStatus()
      personalSyncError.value=''
      return
    }
    limits??=await request<PersonalSyncLimits>('/sync/limits',{signal})
    const captured=await captureSyncData()
    const base=await personalTransaction(['metadata'],'readonly',tx=>idbValue<SyncHashes|undefined>(tx.objectStore('metadata').get(SYNC_BASE_PREFIX+configuration.vault)))??{}
    const localHashes={...captured.hashes}
    for(const key of captured.programDefaults)if(base[key]===undefined&&remote.objects[key]&&remote.objects[key]!.origin!==configuration.device)delete localHashes[key]
    const pendingKey=SYNC_PENDING_PREFIX+configuration.vault
    const pending=await personalTransaction(['metadata'],'readonly',tx=>idbValue<{
      revision:number;manifest:string;local:string
    }|undefined>(tx.objectStore('metadata').get(pendingKey)))
    const local=canonicalSyncValue([localHashes,[...captured.deleted].sort()])
    // Reapply the exact server commit after a crash. A later edit on either
    // side falls back to merging against the last acknowledged base.
    const replay=pending&&pending.revision+1===state.revision&&pending.manifest===state.manifest&&pending.local===local
    const plan=replay?mergeSyncObjects({},{},remote.objects,configuration.device,syncForkKey):
      mergeSyncObjects(base,localHashes,remote.objects,configuration.device,syncForkKey,captured.deleted)
    const values:Record<string,any>=Object.create(null),manifest:SyncManifest={format:'opentrading-sync',version:1,objects:Object.create(null)}
    const blobs=new Map<string,CachedSyncChunk>(),downloaded=new Map<string,Promise<string>>()
    const read=(id:string)=>{let pending=downloaded.get(id);if(!pending){pending=request<PersonalSyncBlob>(vault+'/blobs/'+id,options).then(value=>value.data);downloaded.set(id,pending)}return pending}
    for(const [key,choice] of Object.entries(plan.choices)){
      if(signal.aborted)throw signal.reason
      if(choice.hash===null){manifest.objects[key]=remote.objects[key]?.hash===null?remote.objects[key]!:{hash:null,parts:[],rawBytes:0,origin:configuration.device};continue}
      const original=choice.original??key
      let value=choice.source==='local'||captured.hashes[original]===choice.hash?captured.objects[original]:
        await unpackSyncObject(keys,original,remote.objects[original]!,read)
      const remap=key.startsWith('doc/layouts/')&&plan.conflicts.length>0
      if(choice.original||remap)value=JSON.parse(JSON.stringify(value))
      if(choice.original)value=forkSyncValue(original,key,value,name=>cw('syncConflictCopy',{name}))
      if(remap)remapLayout(value,choice.source==='local'?'local':'remote',plan.conflicts,plan.choices)
      validateSyncData(key,value);values[key]=value
      const hash=choice.original||remap?await syncValueHash(value):choice.hash,existing=remote.objects[key]
      if(existing?.hash===hash){manifest.objects[key]=existing;continue}
      const cacheKey=key+'/'+hash
      let packed=packedCache.get(cacheKey)
      if(!packed){packed=await cachedSyncObject(configuration.vault,key,hash,()=>packSyncObject(keys,key,value,configuration.device));packedCache.set(cacheKey,packed)}
      manifest.objects[key]=packed.reference
      for(const [id,data] of packed.blobs)blobs.set(id,data)
    }
    const references=[...new Set(Object.values(manifest.objects).flatMap(entry=>entry.parts))]
    if(references.length>limits.maxBlobs!)throw Error('syncObjectTooLarge')
    let committed=state
    try{
      if(canonicalSyncValue(manifest.objects)!==canonicalSyncValue(remote.objects)){
        const uploading=new AbortController(),stop=()=>uploading.abort(signal.reason)
        if(signal.aborted)stop();else signal.addEventListener('abort',stop,{once:true})
        try{
          const queue=[...blobs],workers=Array.from({length:Math.min(4,queue.length)},async()=>{
            for(;;){
              const next=queue.shift();if(!next)break
              if(next[1].uploadedAt>Date.now()-23*3600000)continue
              await request(vault+'/blobs/'+next[0],{...options,signal:uploading.signal,method:'PUT',body:JSON.stringify({data:next[1].data})})
              await markSyncChunkUploaded(configuration.vault,next[0]);next[1].uploadedAt=Date.now()
            }
          })
          await Promise.all(workers)
        }catch(cause){uploading.abort(cause);throw cause}
        finally{signal.removeEventListener('abort',stop)}
        const encrypted=await sealSyncManifest(keys,manifest)
        await personalTransaction(['metadata'],'readwrite',async tx=>{
          tx.objectStore('metadata').put({revision:state.revision,manifest:encrypted,local},pendingKey)
        })
        committed=await request<PersonalSyncState>(vault,{...options,method:'PUT',body:JSON.stringify({expectedRevision:state.revision,manifest:encrypted,blobs:references})})
      }
    }catch(cause){
      if(cause instanceof ApiRequestError&&cause.status===409)continue
      if(cause instanceof ApiRequestError&&cause.status===422&&cause.message.includes('尚未全部上传')){
        await resetSyncChunkProgress(configuration.vault);packedCache.clear();continue
      }
      throw cause
    }
    if(signal.aborted)throw signal.reason
    const hashes=Object.fromEntries(Object.entries(manifest.objects).map(([key,entry])=>[key,entry.hash]))
    const changed=await applySyncData(configuration,captured,values,hashes,plan.choices,base,committed)
    await clearSyncCache(configuration.vault)
    await refreshPersonalSyncStatus()
    if(personalSyncConnection.value?.session!==configuration.session)return
    personalSyncConflicts.value+=plan.conflicts.length;personalSyncError.value=''
    if(changed.length)window.dispatchEvent(new CustomEvent('opentrading:personal-sync',{detail:{keys:changed,conflicts:plan.conflicts}}))
    channel?.postMessage({type:'synced',keys:changed});return
  }
  throw Error('syncBusyElsewhere')
}

export function syncPersonalData(){
  if(running){again=true;return running}
  personalSyncBusy.value=true;controller=new AbortController();const current=controller
  running=lock(async()=>{do{again=false;await synchronize(current.signal)}while(again&&!current.signal.aborted)})
    .catch(cause=>{if(!current.signal.aborted)personalSyncError.value=errorText(cause)})
    .finally(()=>{personalSyncBusy.value=false;running=undefined;if(controller===current)controller=undefined})
  return running
}
export function startPersonalSync(){
  if(timer)return
  if(typeof BroadcastChannel!=='undefined'){
    channel=new BroadcastChannel('opentrading:personal-sync')
    channel.onmessage=event=>{
      void refreshPersonalSyncStatus().then(()=>{if(event.data?.type==='connection'){if(!personalSyncConnection.value)controller?.abort();else void syncPersonalData()}})
      if(event.data?.type==='synced'&&event.data.keys?.length)window.dispatchEvent(new CustomEvent('opentrading:personal-sync',{detail:{keys:event.data.keys,conflicts:[]}}))
    }
  }
  const changed=()=>{if(personalSyncConnection.value)void syncPersonalData()}
  const visible=()=>{if(document.visibilityState==='visible')changed()}
  window.addEventListener('opentrading:personal-data-changed',changed);window.addEventListener('online',changed);window.addEventListener('focus',changed);document.addEventListener('visibilitychange',visible)
  stopListeners=()=>{window.removeEventListener('opentrading:personal-data-changed',changed);window.removeEventListener('online',changed);window.removeEventListener('focus',changed);document.removeEventListener('visibilitychange',visible)}
  timer=setInterval(changed,15000);void refreshPersonalSyncStatus().then(changed)
}
export function stopPersonalSync(){if(timer)clearInterval(timer);timer=undefined;controller?.abort();stopListeners?.();stopListeners=undefined;channel?.close();channel=undefined}
