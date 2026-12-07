import { migrateWorkspaceState } from './legacyState'
import { personalDatabase } from '@/modules/personal/browserDatabase'
import { getLocalStorage } from '@/utils/storage'

let legacyPending:Promise<IDBDatabase|undefined>|undefined
const windowId = crypto.randomUUID()
const previousWindowId = (() => {
  try {
    const previous = sessionStorage.getItem('opentrading-chart-draft-window')
    sessionStorage.setItem('opentrading-chart-draft-window', windowId)
    return previous
  } catch { return null }
})()
const database = personalDatabase
export const draftStorageKey = (key: string, scope?: 'window') => scope ? `${key}:window:${windowId}` : key
const pendingPrefix = 'opentrading:chart-draft:'
type PendingDraft = { token: string; value: unknown }
function pendingDraft(key:string):PendingDraft|undefined {
  try {
    const raw = getLocalStorage()?.getItem(pendingPrefix + key), value = raw ? JSON.parse(raw) : undefined
    return value && typeof value.token === 'string' && 'value' in value ? value : undefined
  } catch { return undefined }
}
async function commitDraft(value:unknown,keys:Map<string,string|undefined>,db?:IDBDatabase) {
  db ??= await database()
  return new Promise<void>((resolve,reject)=>{
    const transaction = db.transaction('drafts','readwrite'), store = transaction.objectStore('drafts')
    for (const [key,token] of keys) {
      // A newer write can finish while an older window is still opening its DB.
      if (token === undefined || pendingDraft(key)?.token === token) store.put(value,key)
    }
    transaction.oncomplete = () => {
      for (const [key,token] of keys) if (token !== undefined && pendingDraft(key)?.token === token) {
        try { getLocalStorage()?.removeItem(pendingPrefix + key) } catch { /* The IDB copy is committed. */ }
      }
      resolve()
    }
    transaction.onerror = transaction.onabort = () => reject(transaction.error)
  })
}
function legacyDatabase() {
  return legacyPending ??= new Promise<IDBDatabase|undefined>((resolve) => {
    const open = indexedDB.open('heimdall-chart-workspace')
    // An absent legacy database should stay absent.
    open.onupgradeneeded = () => open.transaction?.abort()
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => resolve(undefined)
  })
}
async function getDraft(db:IDBDatabase,key:string):Promise<unknown> {
  const pending = pendingDraft(key)
  if (pending) {
    await commitDraft(pending.value,new Map([[key,pending.token]]),db)
    return pending.value
  }
  if (!db.objectStoreNames.contains('drafts')) return undefined
  return new Promise((resolve,reject) => {
    const query = db.transaction('drafts').objectStore('drafts').get(key)
    query.onsuccess = () => resolve(query.result)
    query.onerror = () => reject(query.error)
  })
}
export async function readDraft<T>(key:string, scope?:'window'):Promise<T|undefined> {
  const db = await database()
  let value = scope ? await getDraft(db, `${key}:window:${windowId}`) : undefined
  const ownDraft = value !== undefined
  if (scope && value === undefined && previousWindowId) value = await getDraft(db, `${key}:window:${previousWindowId}`)
  if (value === undefined) value = await getDraft(db,key)
  if (value === undefined) {
    const legacy = await legacyDatabase()
    if (legacy) {
      value = await getDraft(legacy,key.replace('opentrading-v7-2','heimdall-v7-2'))
      if (value !== undefined) await writeDraft(key,migrateWorkspaceState(value))
    }
  }
  // Inheriting an older tab's draft is a read, not a new edit. Keep its private
  // copy without replacing the durable last edit used by a fresh window.
  if (scope && !ownDraft && value !== undefined) await storeDraft(key, value, scope, false)
  return migrateWorkspaceState(value) as T|undefined
}
function storeDraft(key:string,value:unknown,scope?:'window',remember=true) {
  const data = JSON.parse(JSON.stringify(value)), token = crypto.randomUUID()
  const pending = JSON.stringify({token,value:data}), keys = new Map<string,string|undefined>()
  // Keep a synchronous, temporary journal before the first await. An unload can
  // cancel IndexedDB work; the next page replays this entry into the formal store.
  // Open windows retain private drafts; a new window resumes the last actual edit.
  for (const stored of new Set([draftStorageKey(key,scope), ...scope && remember ? [key] : []])) {
    let recorded = false
    try { const storage = getLocalStorage(); if (storage) { storage.setItem(pendingPrefix + stored,pending); recorded = true } } catch { /* IDB can still accept the write. */ }
    keys.set(stored,recorded ? token : undefined)
  }
  return commitDraft(data,keys)
}
export const writeDraft = (key:string,value:unknown,scope?:'window') => storeDraft(key,value,scope)

export async function deleteDraft(key:string) {
  try {
    const storage = getLocalStorage(), prefix = pendingPrefix + key
    if (storage) for (let index=storage.length-1;index>=0;index--) {
      const stored = storage.key(index)
      if (stored === prefix || stored?.startsWith(prefix + ':window:')) storage.removeItem(stored)
    }
  } catch { /* Still remove committed drafts if localStorage is unavailable. */ }
  const db=await database()
  return new Promise<void>((resolve,reject)=>{
    const tx=db.transaction('drafts','readwrite'),store=tx.objectStore('drafts'),cursor=store.openKeyCursor()
    cursor.onsuccess=()=>{const row=cursor.result;if(!row)return;const stored=String(row.key);if(stored===key||stored.startsWith(key+':window:'))store.delete(row.primaryKey);row.continue()}
    tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error)
  })
}
