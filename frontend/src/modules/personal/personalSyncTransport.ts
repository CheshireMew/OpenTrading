import {request} from '@/modules/chartWorkspace/api'
import {ApiRequestError} from '@/api/request'

function pause(milliseconds:number,signal?:AbortSignal|null){
  return new Promise<void>((resolve,reject)=>{
    const stop=()=>{clearTimeout(timer);signal?.removeEventListener('abort',stop);reject(signal?.reason)}
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',stop);resolve()},milliseconds)
    if(signal?.aborted)stop();else signal?.addEventListener('abort',stop,{once:true})
  })
}
/** Retry the same body and chunk identity; a lost commit response is idempotent. */
export async function syncRequest<T>(path:string,init:RequestInit={}):Promise<T>{
  for(let attempt=0;;attempt++){
    try{return await request<T>(path,init)}
    catch(cause){
      const status=cause instanceof ApiRequestError?cause.status:null
      const retry=status===408||status===429||status!==null&&status>=500||cause instanceof TypeError||
        cause instanceof Error&&(/^(Failed to fetch|Network Error|Load failed|fetch failed|timeout of )/.test(cause.message))
      if(init.signal?.aborted||!retry||attempt>=3)throw cause
      await pause(1000*2**attempt,init.signal)
    }
  }
}
