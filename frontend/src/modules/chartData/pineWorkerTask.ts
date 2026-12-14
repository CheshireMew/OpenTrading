/** Bounded one-shot Pine jobs shared by the profiler and persistent alerts. */
export function runPineTask<T>(payload:Record<string,any>,options:{signal?:AbortSignal;progress?:(completed:number,total:number)=>void}={}){
  if(options.signal?.aborted)throw options.signal.reason
  const message=JSON.parse(JSON.stringify(payload))
  const worker=new Worker(new URL('../chartWorkspace/backtest.worker.ts',import.meta.url),{type:'module'})
  let rejectRun!:(cause:unknown)=>void,timer:ReturnType<typeof setTimeout>|undefined,stopped=false
  const stop=()=>{stopped=true;clearTimeout(timer);worker.terminate();options.signal?.removeEventListener('abort',cancel)}
  function cancel(){if(!stopped){stop();rejectRun(options.signal?.reason??new DOMException('Cancelled','AbortError'))}}
  const result=new Promise<T>((resolve,reject)=>{
    rejectRun=reject
    timer=setTimeout(()=>{stop();reject(new Error('computeTimeout'))},60000)
    worker.onerror=event=>{stop();reject(new Error(event.message))}
    worker.onmessage=({data})=>{
      if(stopped)return
      if(data.type==='progress'&&data.value.progress.phase==='computing')options.progress?.(data.value.progress.completed,data.value.progress.total)
      else if(data.type==='completed'){stop();resolve(data.result)}
      else if(data.type==='error'){stop();reject(new Error(data.message))}
    }
    options.signal?.addEventListener('abort',cancel,{once:true})
    try{worker.postMessage(message)}catch(cause){stop();reject(cause)}
  })
  return {result,cancel}
}
