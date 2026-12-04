export type SyncConnection={vault:string;secret:string}
export type SyncKeys={vault:string;authorization:string;encryption:CryptoKey}
export type SyncReference={hash:string|null;parts:string[];rawBytes:number;origin:string}
export type SyncManifest={format:'opentrading-sync';version:1;objects:Record<string,SyncReference>}
export const SYNC_CHUNK_BYTES=256*1024
const text=new TextEncoder(),decodeText=new TextDecoder('utf-8',{fatal:true})
const buffer=(bytes:Uint8Array)=>Uint8Array.from(bytes).buffer
export function encodeSyncBytes(bytes:Uint8Array){
  let result=''
  for(let index=0;index<bytes.length;index+=16384)result+=String.fromCharCode(...bytes.subarray(index,index+16384))
  return btoa(result).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_')
}
export function decodeSyncBytes(value:string){
  if(!/^[A-Za-z0-9_-]+$/.test(value))throw Error('syncInvalidData')
  const bytes=Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-value.length%4)%4)),char=>char.charCodeAt(0))
  if(encodeSyncBytes(bytes)!==value)throw Error('syncInvalidData')
  return bytes
}
export function createSyncConnection():SyncConnection{
  if(!crypto.subtle)throw Error('syncSecureRequired')
  return {vault:crypto.randomUUID().replace(/-/g,''),secret:encodeSyncBytes(crypto.getRandomValues(new Uint8Array(32)))}
}
export const syncConnectionCode=(connection:SyncConnection)=>'ot1.'+connection.vault+'.'+connection.secret
export function parseSyncConnection(code:string):SyncConnection{
  const match=/^ot1\.([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(code.trim())
  if(!match||decodeSyncBytes(match[2]!).length!==32)throw Error('syncInvalidCode')
  return {vault:match[1]!,secret:match[2]!}
}
export async function syncKeys(connection:SyncConnection):Promise<SyncKeys>{
  if(!crypto.subtle)throw Error('syncSecureRequired')
  const source=await crypto.subtle.importKey('raw',buffer(decodeSyncBytes(connection.secret)),'HKDF',false,['deriveBits','deriveKey'])
  const parameters=(info:string)=>({name:'HKDF',hash:'SHA-256',salt:buffer(text.encode(connection.vault)),info:buffer(text.encode(info))})
  const authorization=encodeSyncBytes(new Uint8Array(await crypto.subtle.deriveBits(parameters('opentrading-sync-auth-v1'),source,256)))
  const encryption=await crypto.subtle.deriveKey(parameters('opentrading-sync-encryption-v1'),source,{name:'AES-GCM',length:256},false,['encrypt','decrypt'])
  return {vault:connection.vault,authorization,encryption}
}
export async function syncDigest(bytes:Uint8Array){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',buffer(bytes))),byte=>byte.toString(16).padStart(2,'0')).join('')
}
export function canonicalSyncValue(value:unknown):string{
  const stable=(input:any):any=>Array.isArray(input)?input.map(stable):input&&typeof input==='object'
    ?Object.fromEntries(Object.keys(input).sort().filter(key=>input[key]!==undefined).map(key=>[key,stable(input[key])])):input
  const result=JSON.stringify(stable(value))
  if(result===undefined)throw Error('syncInvalidData')
  return result
}
export const syncValueHash=(value:unknown)=>syncDigest(text.encode(canonicalSyncValue(value)))
export async function encryptSyncBytes(keys:SyncKeys,bytes:Uint8Array,context:string){
  const iv=crypto.getRandomValues(new Uint8Array(12))
  const encrypted=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv:buffer(iv),additionalData:buffer(text.encode(keys.vault+'/'+context))},keys.encryption,buffer(bytes)))
  const packed=new Uint8Array(iv.length+encrypted.length);packed.set(iv);packed.set(encrypted,iv.length)
  return packed
}
export async function decryptSyncBytes(keys:SyncKeys,packed:Uint8Array,context:string){
  if(packed.length<28)throw Error('syncInvalidData')
  try{return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:buffer(packed.subarray(0,12)),additionalData:buffer(text.encode(keys.vault+'/'+context))},keys.encryption,buffer(packed.subarray(12))))}
  catch{throw Error('syncInvalidData')}
}
export async function sealSyncManifest(keys:SyncKeys,value:SyncManifest){
  return encodeSyncBytes(await encryptSyncBytes(keys,text.encode(canonicalSyncValue(value)),'manifest/v1'))
}
export async function openSyncManifest(keys:SyncKeys,value:string|null):Promise<SyncManifest>{
  if(!value)return {format:'opentrading-sync',version:1,objects:{}}
  let parsed:any
  try{parsed=JSON.parse(decodeText.decode(await decryptSyncBytes(keys,decodeSyncBytes(value),'manifest/v1')))}catch{throw Error('syncInvalidData')}
  if(parsed?.format!=='opentrading-sync'||parsed.version!==1||!parsed.objects||typeof parsed.objects!=='object'||Array.isArray(parsed.objects)||Object.keys(parsed.objects).length>50000)throw Error('syncInvalidData')
  for(const [key,entry] of Object.entries(parsed.objects) as [string,any][]){
    if(key.length>1000||!entry||entry.hash!==null&&!/^[a-f0-9]{64}$/.test(entry.hash)||!Array.isArray(entry.parts)||entry.parts.length>2048||
      entry.parts.some((part:unknown)=>typeof part!=='string'||!/^[a-f0-9]{64}$/.test(part))||!Number.isSafeInteger(entry.rawBytes)||entry.rawBytes<0||entry.rawBytes>256*1024*1024||
      typeof entry.origin!=='string'||entry.origin.length>100||entry.hash===null&&(entry.parts.length||entry.rawBytes)||entry.hash!==null&&!entry.parts.length)throw Error('syncInvalidData')
  }
  return parsed
}
export async function packSyncObject(keys:SyncKeys,key:string,value:unknown,origin:string){
  const raw=text.encode(canonicalSyncValue(value)),hash=await syncDigest(raw)
  if(raw.length>256*1024*1024)throw Error('syncObjectTooLarge')
  const compressed=new Uint8Array(await new Response(new Blob([buffer(raw)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer())
  const blobs=new Map<string,string>(),parts:string[]=[]
  for(let offset=0;offset<compressed.length;offset+=SYNC_CHUNK_BYTES){
    const encrypted=await encryptSyncBytes(keys,compressed.subarray(offset,offset+SYNC_CHUNK_BYTES),key+'/'+hash+'/'+parts.length)
    const id=await syncDigest(encrypted);blobs.set(id,encodeSyncBytes(encrypted));parts.push(id)
  }
  return {reference:{hash,parts,rawBytes:raw.length,origin} satisfies SyncReference,blobs}
}
export async function unpackSyncObject(keys:SyncKeys,key:string,reference:SyncReference,read:(id:string)=>Promise<string>):Promise<unknown>{
  if(reference.hash===null)return undefined
  const chunks:BlobPart[]=[]
  for(let index=0;index<reference.parts.length;index++){
    const id=reference.parts[index]!,bytes=decodeSyncBytes(await read(id))
    if(await syncDigest(bytes)!==id)throw Error('syncInvalidData')
    chunks.push(buffer(await decryptSyncBytes(keys,bytes,key+'/'+reference.hash+'/'+index)))
  }
  const reader=new Blob(chunks).stream().pipeThrough(new DecompressionStream('gzip')).getReader(),raw:Uint8Array[]=[]
  let count=0
  try{
    for(;;){const part=await reader.read();if(part.done)break;count+=part.value.length;if(count>reference.rawBytes)throw Error('syncInvalidData');raw.push(part.value)}
  }finally{await reader.cancel()}
  const value=new Uint8Array(count);let offset=0
  for(const part of raw){value.set(part,offset);offset+=part.length}
  if(count!==reference.rawBytes||await syncDigest(value)!==reference.hash)throw Error('syncInvalidData')
  try{return JSON.parse(decodeText.decode(value))}catch{throw Error('syncInvalidData')}
}
