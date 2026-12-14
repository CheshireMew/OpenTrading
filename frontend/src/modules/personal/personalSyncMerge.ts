import type {SyncReference} from './personalSyncCrypto'

export type SyncHashes=Record<string,string|null>
export type SyncChoice={source:'local'|'remote'|'deleted';key:string;hash:string|null;original?:string}
export type SyncMerge={choices:Record<string,SyncChoice>;conflicts:{original:string;copy:string}[]}
const owns=(object:object,key:string)=>Object.prototype.hasOwnProperty.call(object,key)

/** Compare against the last acknowledged value, never against wall clocks. */
export function mergeSyncObjects(base:SyncHashes,local:SyncHashes,remote:Record<string,SyncReference>,device:string,
  fork:(key:string,hash:string)=>string,deleted:ReadonlySet<string>=new Set()):SyncMerge{
  const choices:Record<string,SyncChoice>=Object.create(null),conflicts:{original:string;copy:string}[]=[]
  const keys=new Set([...Object.keys(base),...Object.keys(local),...Object.keys(remote),...deleted])
  for(const key of [...keys].sort()){
    const here=owns(local,key)?local[key]!:null,there=remote[key]?.hash
    const known=owns(base,key),before=known?base[key]:undefined
    // An interrupted PUT can leave a fork on the server that this device
    // has never applied. Origin alone is not evidence of a local deletion.
    const own=remote[key]?.origin===device&&(known||here!==null||deleted.has(key))
    const localChanged=own?here!==there:known?here!==before:here!==null||deleted.has(key)
    const remoteChanged=own?false:known?(there??null)!==before:there!==undefined
    if(!localChanged){
      if(there!==undefined)choices[key]={key,hash:there,source:there===null?'deleted':'remote'}
      else if(known)choices[key]={key,hash:null,source:'deleted'}
    }else if(!remoteChanged||here===there){
      choices[key]={key,hash:here,source:here===null?'deleted':'local'}
    }else{
      // Deletion wins the original identity. Preserve the edited content under
      // a stable new identity so a returning offline device cannot resurrect it.
      const removed=here===null||there===null||there===undefined
      choices[key]={key,hash:removed?null:there!,source:removed?'deleted':'remote'}
      const hash=here??there
      if(hash){
        const copy=fork(key,hash)
        if(!keys.has(copy)){
          choices[copy]={key:copy,hash,source:here===null?'remote':'local',original:key}
          conflicts.push({original:key,copy})
        }
      }
    }
  }
  return {choices,conflicts}
}
