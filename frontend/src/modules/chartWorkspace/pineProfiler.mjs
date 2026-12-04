// Opt-in measurements of actual script evaluation and public Pine calls.
// Awaited calls include their wait time; nested timings are inclusive.
export function createPineProfiler(clock=()=>performance.now()) {
  const installed=new WeakSet(),functions=new Map(),restore=[]
  let evaluations=0,executionMs=0,firstBar=null,lastBar=null
  const started=clock(),ignored=new Set(['param','constructor','prototype','context','any','toString','valueOf','syncToPlot','rollbackFromBar','setLive'])
  function wrap(owner,key,name){
    const descriptor=Object.getOwnPropertyDescriptor(owner,key),original=descriptor?.value
    if(typeof original!=='function'||descriptor.writable===false&&descriptor.configurable===false)return
    const measured=function(...args){
      const start=clock(),stat=functions.get(name)??{name,calls:0,total_ms:0}
      stat.calls++;functions.set(name,stat)
      let asynchronous=false
      try{
        const value=original.apply(this,args)
        if(value&&typeof value.then==='function'){asynchronous=true;return Promise.resolve(value).finally(()=>{stat.total_ms+=Math.max(0,clock()-start)})}
        return value
      }finally{if(!asynchronous)stat.total_ms+=Math.max(0,clock()-start)}
    }
    for(const [name,d] of Object.entries(Object.getOwnPropertyDescriptors(original)))if(!['length','name','prototype','arguments','caller'].includes(name))Object.defineProperty(measured,name,d)
    Object.defineProperty(owner,key,{...descriptor,value:measured})
    restore.push(()=>{if(owner[key]===measured)Object.defineProperty(owner,key,descriptor)})
  }
  function methods(value,prefix,depth=0){
    if(!value||!['object','function'].includes(typeof value)||depth>2)return
    if(Object.getOwnPropertyDescriptor(value,'any')?.value)wrap(value,'any',prefix)
    for(const [name,d] of Object.entries(Object.getOwnPropertyDescriptors(value))){
      if(ignored.has(name)||name.startsWith('_')||/^\d+$/.test(name))continue
      if(typeof d.value==='function')wrap(value,name,prefix+'.'+name)
      else if(d.value&&typeof d.value==='object')methods(d.value,prefix+'.'+name,depth+1)
    }
    for(let prototype=Object.getPrototypeOf(value);prototype&&prototype!==Object.prototype&&prototype!==Function.prototype;prototype=Object.getPrototypeOf(prototype))for(const [name,d] of Object.entries(Object.getOwnPropertyDescriptors(prototype))){
      if(ignored.has(name)||name.startsWith('_')||Object.hasOwn(value,name)||typeof d.value!=='function')continue
      Object.defineProperty(value,name,{value:d.value,writable:true,configurable:true});wrap(value,name,prefix+'.'+name)
    }
  }
  function install(context){
    if(installed.has(context))return
    installed.add(context)
    for(const [name,descriptor] of Object.entries(Object.getOwnPropertyDescriptors(context.pine))){
      if(name.startsWith('_')||ignored.has(name))continue
      if(typeof descriptor.value==='function')wrap(context.pine,name,name)
      else methods(descriptor.value,name)
    }
  }
  async function evaluate(context,callback){
    install(context);const start=clock(),time=context.marketData[context.idx]?.openTime
    firstBar??=time;lastBar=time;evaluations++
    try{return await callback()}
    finally{executionMs+=Math.max(0,clock()-start)}
  }
  function finish(bars){
    const result={version:1,method:'evaluation-and-public-functions',clock:'wall-time',inclusive:true,elapsed_ms:Math.max(0,clock()-started),execution_ms:executionMs,bars,evaluations,first_bar:firstBar,last_bar:lastBar,
      functions:[...functions.values()].map(item=>({...item,average_ms:item.total_ms/item.calls})).sort((a,b)=>b.total_ms-a.total_ms)}
    for(const reset of restore.reverse())reset()
    return result
  }
  return {evaluate,finish}
}
