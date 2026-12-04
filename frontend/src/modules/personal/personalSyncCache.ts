import {idbValue,personalTransaction} from './browserDatabase'
import type {SyncReference} from './personalSyncCrypto'

const OBJECTS='personal-sync-objects',CHUNKS='personal-sync-chunks'
export type CachedSyncChunk={vault:string;id:string;data:string;uploadedAt:number}
export type CachedSyncObject={reference:SyncReference;blobs:Map<string,CachedSyncChunk>}
type StoredObject={vault:string;key:string;hash:string;reference:SyncReference}
const range=(vault:string)=>IDBKeyRange.bound([vault],[vault,[]])

async function hydrate(tx:IDBTransaction,entry:StoredObject):Promise<CachedSyncObject>{
  const chunks=await Promise.all(entry.reference.parts.map(id=>idbValue<CachedSyncChunk|undefined>(tx.objectStore(CHUNKS).get([entry.vault,id]))))
  if(chunks.some(chunk=>!chunk))throw Error('syncInvalidData')
  return {reference:entry.reference,blobs:new Map(chunks.map(chunk=>[chunk!.id,chunk!]))}
}
export async function cachedSyncObject(vault:string,key:string,hash:string,pack:()=>Promise<{reference:SyncReference;blobs:Map<string,string>}>){
  const saved=await personalTransaction([OBJECTS,CHUNKS],'readonly',async tx=>{
    const object=await idbValue<StoredObject|undefined>(tx.objectStore(OBJECTS).get([vault,key,hash]))
    return object?hydrate(tx,object):undefined
  })
  if(saved)return saved
  const created=await pack()
  return personalTransaction([OBJECTS,CHUNKS],'readwrite',async tx=>{
    const objects=tx.objectStore(OBJECTS),existing=await idbValue<StoredObject|undefined>(objects.get([vault,key,hash]))
    if(existing)return hydrate(tx,existing)
    const entry={vault,key,hash,reference:created.reference}
    for(const [id,data] of created.blobs)tx.objectStore(CHUNKS).put({vault,id,data,uploadedAt:0} satisfies CachedSyncChunk)
    objects.put(entry)
    return {reference:created.reference,blobs:new Map([...created.blobs].map(([id,data])=>[id,{vault,id,data,uploadedAt:0}]))}
  })
}
export async function markSyncChunkUploaded(vault:string,id:string){
  return personalTransaction([CHUNKS],'readwrite',async tx=>{
    const store=tx.objectStore(CHUNKS),row=await idbValue<CachedSyncChunk|undefined>(store.get([vault,id]))
    if(row)store.put({...row,uploadedAt:Date.now()})
  })
}
export async function resetSyncChunkProgress(vault:string){
  return personalTransaction([CHUNKS],'readwrite',tx=>{
    const request=tx.objectStore(CHUNKS).openCursor(range(vault))
    request.onsuccess=()=>{const row=request.result;if(row){row.update({...row.value,uploadedAt:0});row.continue()}}
  })
}
export async function clearSyncCache(vault:string){
  return personalTransaction([OBJECTS,CHUNKS],'readwrite',tx=>{tx.objectStore(OBJECTS).delete(range(vault));tx.objectStore(CHUNKS).delete(range(vault))})
}
