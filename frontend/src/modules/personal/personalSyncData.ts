import {idbValue,personalTransaction,markSyncChange,SYNC_CHANGE_KEY} from './browserDatabase'
import {isBackupPreference} from './browserPreferences'
import {getLocalStorage} from '@/utils/storage'
import {canonicalSyncValue,syncValueHash,type SyncConnection} from './personalSyncCrypto'
import type {SyncHashes,SyncChoice} from './personalSyncMerge'
import {request} from '@/api/workspaceRequest'
import type {WorkspaceDocument} from '@/modules/chartWorkspace/generatedContracts'
import {saveLayoutRevision} from './layoutRevisions'

export const SYNC_CONFIG_KEY='personal-sync'
export const SYNC_BASE_PREFIX='personal-sync-base:'
export const SYNC_PENDING_PREFIX='personal-sync-pending:'
export type PersonalSyncConfiguration=SyncConnection&{device:string;session?:string;lastAt:number;revision:number;bytesUsed:number}
export type SyncDataSnapshot={objects:Record<string,any>;hashes:SyncHashes;deleted:Set<string>;programDefaults:Set<string>;stamp?:string}
type DocumentKind='layouts'|'watchlists'|'scripts'
type PortableDocument=Omit<WorkspaceDocument,'version'>
const kinds=['layouts','watchlists','scripts']
const documentKey=(kind:string,id:string)=>'doc/'+kind+'/'+encodeURIComponent(id)
const preferenceKey=(key:string)=>'pref/'+encodeURIComponent(key)
const conflictPrefix='personal-sync-conflict:'
const removedPrefix='personal-sync-removed:'
let initialWatchlists:Promise<WorkspaceDocument[]>|undefined
const same=(left:unknown,right:unknown)=>canonicalSyncValue(left??null)===canonicalSyncValue(right??null)
const portable=(document:WorkspaceDocument):PortableDocument=>{const {version:_,...data}=document;return data}
// Trading balances and running-account parameters remain owned by their device.
export const isSyncPreference=(key:string)=>isBackupPreference(key)&&!['opentrading:paper-capital','opentrading:paper-costs','opentrading:paper-margin'].includes(key)
export const readSyncConfiguration=()=>personalTransaction(['metadata'],'readonly',tx=>idbValue<PersonalSyncConfiguration|undefined>(tx.objectStore('metadata').get(SYNC_CONFIG_KEY)))
export function watchPersonalSyncConnection(activate:()=>Promise<unknown>){
  const check=()=>{void readSyncConfiguration().then(configuration=>{if(configuration)return activate()}).catch(()=>{})}
  const channel=typeof BroadcastChannel!=='undefined'?new BroadcastChannel('opentrading:personal-sync'):undefined
  if(channel)channel.onmessage=event=>{if(event.data?.type==='connection')check()}
  check()
  return ()=>channel?.close()
}

function localPreferences(){
  const storage=getLocalStorage(),values:Record<string,string>=Object.create(null)
  if(storage)for(let index=0;index<storage.length;index++){
    const key=storage.key(index);if(key&&isSyncPreference(key)){const value=storage.getItem(key);if(value!==null)values[preferenceKey(key)]=value}
  }
  return values
}

// Only a completed round with no outstanding local apply can be reused.
// Preferences live outside IndexedDB and may change without a storage event.
let settled:{session:string;revision:number;stamp?:string;preferences:string}|undefined
export async function acknowledgeUnchanged(configuration:PersonalSyncConfiguration,revision:number){
  const previous=settled
  if(!previous||previous.session!==configuration.session||previous.revision!==revision||configuration.revision!==revision)return false
  const {waitForWorkspaceWrites}=await import('./workspaceDocuments')
  await waitForWorkspaceWrites()
  return personalTransaction(['metadata'],'readwrite',async tx=>{
    const store=tx.objectStore('metadata')
    const current=await idbValue<PersonalSyncConfiguration|undefined>(store.get(SYNC_CONFIG_KEY))
    if(current?.session!==previous.session||current.revision!==revision||
      await idbValue(store.get(SYNC_CHANGE_KEY))!==previous.stamp||await idbValue(store.get('personal-sync-preferences'))||
      canonicalSyncValue(localPreferences())!==previous.preferences)return false
    store.put({...current,lastAt:Date.now()},SYNC_CONFIG_KEY)
    return true
  })
}

export async function captureSyncData():Promise<SyncDataSnapshot>{
  settled=undefined
  await applySyncPreferences()
  const {browserWorkspaceDocuments,waitForWorkspaceWrites}=await import('./workspaceDocuments')
  await waitForWorkspaceWrites();await browserWorkspaceDocuments.ready()
  const defaults=await(initialWatchlists??=request<WorkspaceDocument[]>('/defaults/watchlists',{},5000).catch(()=>{initialWatchlists=undefined;return []}))
  const objects:Record<string,any>=Object.create(null),deleted=new Set<string>(),programDefaults=new Set<string>()
  const stamp=await personalTransaction(['documents','metadata'],'readonly',async tx=>{
    const documents=await idbValue<any[]>(tx.objectStore('documents').getAll())
    for(const row of documents)if(!row.archived&&!row.document.readonly){
      const key=documentKey(row.kind,row.id);objects[key]=portable(row.document)
      if(row.kind==='watchlists'&&row.document.version===1&&defaults.some(initial=>initial.id===row.id&&same([initial.name,initial.data],[row.document.name,row.document.data])))programDefaults.add(key)
    }
    const store=tx.objectStore('metadata'),keys=await idbValue(store.getAllKeys()),values=await idbValue(store.getAll())
    keys.forEach((key,index)=>{
      const name=String(key),removed=/^deleted:(layouts|watchlists|scripts):(.+)$/.exec(name)
      if(removed)deleted.add(documentKey(removed[1]!,removed[2]!))
      if(name.startsWith(removedPrefix))deleted.add(name.slice(removedPrefix.length))
      if(name.startsWith(conflictPrefix))objects[name.slice(conflictPrefix.length)]=values[index]
    })
    return values[keys.indexOf(SYNC_CHANGE_KEY)] as string|undefined
  })
  Object.assign(objects,localPreferences())
  const hashes:SyncHashes=Object.fromEntries(await Promise.all(Object.entries(objects).map(async([key,value])=>[key,await syncValueHash(value)])))
  for(const key of Object.keys(objects))deleted.delete(key)
  return {objects,hashes,deleted,programDefaults,stamp}
}

export function syncForkKey(key:string,hash:string){
  const parts=key.split('/')
  if(parts[0]==='doc')return documentKey(parts[1]!,decodeURIComponent(parts[2]!)+'-conflict-'+hash.slice(0,24))
  return 'conflict/'+encodeURIComponent(key)+'/'+hash
}

export function forkSyncValue(original:string,key:string,value:any,name:(value:string)=>string){
  if(key.startsWith('doc/'))return {...value,id:decodeURIComponent(key.split('/')[2]!),name:name(value.name).slice(0,160),readonly:false}
  return {key:original,value}
}

export function validateSyncData(key:string,value:any){
  const parts=key.split('/')
  if(parts[0]==='doc'){
    if(parts.length!==3||!kinds.includes(parts[1]!)||!value||typeof value!=='object'||Array.isArray(value)||
      value.id!==decodeURIComponent(parts[2]!)||typeof value.name!=='string'||!value.name.trim()||value.name.length>160||
      !Number.isFinite(value.updated_at)||!value.data||typeof value.data!=='object'||Array.isArray(value.data)||value.readonly===true||
      parts[1]==='scripts'&&typeof value.data.source!=='string')throw Error('syncInvalidData')
  }else if(parts[0]==='pref'){
    if(parts.length!==2||!isSyncPreference(decodeURIComponent(parts[1]!))||typeof value!=='string')throw Error('syncInvalidData')
  }else if(parts[0]==='conflict'){
    if(!value||typeof value!=='object'||typeof value.key!=='string'||!value.key.startsWith('pref/')||typeof value.value!=='string'||
      !isSyncPreference(decodeURIComponent(value.key.slice(5))))throw Error('syncInvalidData')
  }else throw Error('syncInvalidData')
}

/** Apply only records unchanged since capture. Advance each object's base only
 * when its remote value was applied, or the committed value came from here. */
export async function applySyncData(configuration:PersonalSyncConfiguration,captured:SyncDataSnapshot,objects:Record<string,any>,
  hashes:SyncHashes,choices:Record<string,SyncChoice>,base:SyncHashes,server:{revision:number;bytesUsed:number}){
  for(const [key,value] of Object.entries(objects))validateSyncData(key,value)
  const changed:string[]=[],preferences:Record<string,string|null>={}
  const savedBase={...base}
  const checkpoint=await personalTransaction(['documents','revisions','metadata','drafts'],'readwrite',async tx=>{
    const metadata=tx.objectStore('metadata'),current=await idbValue<PersonalSyncConfiguration|undefined>(metadata.get(SYNC_CONFIG_KEY))
    if(!current||current.vault!==configuration.vault||current.secret!==configuration.secret||current.session!==configuration.session)return
    // An intervening write can introduce an entirely new document outside
    // the captured keys. Never acknowledge that change as already uploaded.
    let stable=await idbValue(metadata.get(SYNC_CHANGE_KEY))===captured.stamp
    const documents=tx.objectStore('documents'),revisions=tx.objectStore('revisions')
    for(const [key,hash] of Object.entries(hashes)){
      const choice=choices[key],parts=key.split('/'),value=objects[key]
      if(parts[0]==='doc'){
        const kind=parts[1] as DocumentKind,id=decodeURIComponent(parts[2]!),old=await idbValue<any>(documents.get([kind,id]))
        const live=old&&!old.archived?portable(old.document):undefined
        if(old?.document.readonly){stable=false;continue}
        if(!same(live,captured.objects[key])){
          stable=false
          if(choice?.source==='local'&&!choice.original)savedBase[key]=hash
          continue
        }
        savedBase[key]=hash
        if(hash===null){
          if(old){documents.delete([kind,id]);revisions.delete(IDBKeyRange.bound([kind,id,0],[kind,id,Number.MAX_SAFE_INTEGER]));changed.push(key)}
          metadata.put(Date.now(),'deleted:'+kind+':'+id);if(kind==='layouts')tx.objectStore('drafts').delete('layout:'+id)
        }else if(!same(live,value)){
          const document={...value,version:(old?.document.version??0)+1,readonly:false}
          documents.put({kind,id,document,archived:false})
          if(kind==='layouts')saveLayoutRevision(tx,document,old?.document)
          else revisions.put({kind,id,version:document.version,document})
          metadata.delete('deleted:'+kind+':'+id);changed.push(key)
        }
      }else if(parts[0]==='pref'){
        const name=decodeURIComponent(parts[1]!),storage=getLocalStorage(),live=storage?.getItem(name)??undefined
        savedBase[key]=hash
        if(same(live,captured.objects[key])&&!same(live,value)){preferences[name]=hash===null?null:value;changed.push(key)}
      }else if(parts[0]==='conflict'){
        const live=await idbValue(metadata.get(conflictPrefix+key))
        if(!same(live,captured.objects[key])){stable=false;continue}
        savedBase[key]=hash
        if(hash===null)metadata.delete(conflictPrefix+key)
        else metadata.put(value,conflictPrefix+key)
        if(!same(live,value))changed.push(key)
      }
    }
    const stamp=changed.length?markSyncChange(tx):captured.stamp
    metadata.put(savedBase,SYNC_BASE_PREFIX+configuration.vault)
    metadata.delete(SYNC_PENDING_PREFIX+configuration.vault)
    metadata.put({...current,revision:server.revision,bytesUsed:server.bytesUsed,lastAt:Date.now()},SYNC_CONFIG_KEY)
    // Recover a committed preference change even if the tab closes before its
    // localStorage mirror is updated. The expected value protects newer edits.
    if(Object.keys(preferences).length)metadata.put({vault:configuration.vault,preferences,expected:Object.fromEntries(Object.keys(preferences).map(key=>[key,captured.objects[preferenceKey(key)]??null]))},'personal-sync-preferences')
    if(stable&&current.session)return {session:current.session,revision:server.revision,stamp}
  })
  await applySyncPreferences()
  if(checkpoint){
    const expected=Object.fromEntries(Object.entries(objects).filter(([key])=>key.startsWith('pref/')))
    settled={...checkpoint,preferences:canonicalSyncValue(expected)}
  }
  return changed
}

export async function applySyncPreferences(){
  const pending=await personalTransaction(['metadata'],'readonly',tx=>idbValue<any>(tx.objectStore('metadata').get('personal-sync-preferences')))
  const storage=getLocalStorage();if(!pending||!storage)return
  try{for(const [key,value] of Object.entries(pending.preferences)){
    if(!isSyncPreference(key)||storage.getItem(key)!==pending.expected[key])continue
    if(value===null)storage.removeItem(key);else if(typeof value==='string')storage.setItem(key,value)
    window.dispatchEvent(new StorageEvent('storage',{key,newValue:typeof value==='string'?value:null,oldValue:pending.expected[key]}))
  }}catch{return}
  await personalTransaction(['metadata'],'readwrite',async tx=>{
    const store=tx.objectStore('metadata'),latest=await idbValue<any>(store.get('personal-sync-preferences'))
    if(same(latest,pending))store.delete('personal-sync-preferences')
  })
}

export async function syncPreferenceConflicts(){
  return personalTransaction(['metadata'],'readonly',async tx=>{
    const store=tx.objectStore('metadata'),keys=await idbValue(store.getAllKeys()),values=await idbValue(store.getAll())
    return keys.flatMap((key,index)=>String(key).startsWith(conflictPrefix)?[{id:String(key).slice(conflictPrefix.length),...values[index]}]:[])
  })
}
export function validateSyncPreferenceCopies(copies:unknown):asserts copies is {id:string;key:string;value:string}[]{
  if(!Array.isArray(copies)||copies.length>50000)throw Error('syncInvalidData')
  for(const copy of copies){
    if(!copy||typeof copy.id!=='string'||!copy.id.startsWith('conflict/')||copy.id.length>1000)throw Error('syncInvalidData')
    validateSyncData(copy.id,{key:copy.key,value:copy.value})
  }
}
export async function restoreSyncPreferenceCopies(tx:IDBTransaction,copies:{id:string;key:string;value:string}[]){
  const store=tx.objectStore('metadata')
  if(copies.length)markSyncChange(tx)
  for(const copy of copies){
    let id=copy.id
    const previous=await idbValue(store.get(conflictPrefix+id)),removed=await idbValue(store.get(removedPrefix+id))
    const value={key:copy.key,value:copy.value}
    if(removed||previous&&!same(previous,value))id=id.slice(0,950)+'-import-'+crypto.randomUUID()
    store.put(value,conflictPrefix+id)
  }
}
export async function restoreSyncPreferenceConflict(id:string){
  const value=await personalTransaction(['metadata'],'readonly',tx=>idbValue<any>(tx.objectStore('metadata').get(conflictPrefix+id)))
  if(!value||!value.key?.startsWith('pref/'))return
  const key=decodeURIComponent(value.key.slice(5)),storage=getLocalStorage()
  if(!isSyncPreference(key)||!storage)return
  storage.setItem(key,value.value);window.dispatchEvent(new StorageEvent('storage',{key,newValue:value.value}))
  await personalTransaction(['metadata'],'readwrite',tx=>{markSyncChange(tx);tx.objectStore('metadata').delete(conflictPrefix+id);tx.objectStore('metadata').put(Date.now(),removedPrefix+id)})
}
