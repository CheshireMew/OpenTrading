import { PineEngine } from '@luxalgo/vela-pinets'
import type { ExecutionSession, PreparedScript, ExecutionRequest,ExecutionHandlers } from '@luxalgo/vela/plugin'
import { PINE_ENGINE_VERSION } from './pineCompatibility.mjs'
import { Indicator } from 'pinets'
import {setPineLibrarySources} from './pineLibraries.mjs'
import {pineLibraryTitle} from './pineLibrarySyntax.mjs'
import {createPineChartSession} from './pineChartHistory.mjs'
import {isTickTimeframe} from './intervals.mjs'
import {isPriceChart} from './priceChartTypes'
import { installPineRuntimeCompat,setPinePrimaryBars,setPineSymbolCatalog,setPineReplayTime } from './pineRuntimeCompat.mjs'
installPineRuntimeCompat()

// This worker imports the same pinned PineTS as the Node worker. The addon ships
// a prebuilt worker with a separately embedded runtime; do not use that bundle.
const engine=new PineEngine()
let prepared:PreparedScript,session:ExecutionSession|undefined,bars:ExecutionRequest['bars']=[]
let market:ExecutionRequest['market']|undefined
let fetchId=0
const fetches=new Map<number,{resolve:(bars:any)=>void;reject:(e:Error)=>void}>()
const send=(value:unknown)=>postMessage(value)
let replaying=false,queue=Promise.resolve(),complete:(()=>void)|undefined
function completion(){return replaying?new Promise<void>(resolve=>{complete=resolve}):undefined}
function finish(){complete?.();complete=undefined}
async function handle(data:any){
  try{
    if(data.type==='metadata'){
      setPineLibrarySources(data.libraries??{})
      if(pineLibraryTitle(data.source)){send({type:'metadata',kind:'library',inputs:[],props:{}});return}
      const indicator=new Indicator(data.source)
      indicator.prepare()
      send({type:'metadata',kind:indicator.getDeclarationType(),inputs:indicator.getInputsMeta(),props:Object.fromEntries(indicator.getPropsMeta().map(p=>[p.name,indicator.prop[p.name]]))})
    }else if(data.type==='prepare'){
      setPineLibrarySources(data.libraries??{})
      prepared=await engine.prepare(data.source,data.instanceId)
      send({type:'prepared',prepared,version:PINE_ENGINE_VERSION})
    }else if(data.type==='execute'){
      const done=completion()
      setPineReplayTime(data.clock)
      setPineSymbolCatalog(data.catalog??[])
      bars=data.request.bars
      market=data.request.market;setPinePrimaryBars(market!.symbol,market!.timeframe,bars,market!.chartStyle)
      const request={...data.request,prepared,getBars:()=>bars,fetchSeries:data.fetchSeriesAvailable?(...args:any[])=>new Promise((resolve,reject)=>{
        const id=++fetchId;fetches.set(id,{resolve,reject});send({type:'fetch',id,args})
      }):undefined}
      const handlers:ExecutionHandlers={onModel:model=>send({type:'model',model}),onError:error=>{send({type:'error',message:error.message});finish()},
        onWarning:warning=>send({type:'warning',warning}),onAlert:alert=>send({type:'alert',alert}),onDone:()=>{send({type:'done'});finish()}}
      const windowed=!replaying&&request.mode==='live'&&!isTickTimeframe(request.market.timeframe)&&!isPriceChart(request.market.chartStyle)
      session=windowed?createPineChartSession(engine,request,handlers,{source:data.request.prepared.token.source}):engine.execute(request,handlers)
      await done
    }else if(data.type==='bars'){
      const done=completion()
      setPineReplayTime(data.clock)
      if(data.full)bars=data.bars
      else for(const bar of data.bars){
        const last=bars[bars.length-1]
        if(last&&last.time===bar.time)bars[bars.length-1]=bar
        else if(!last||bar.time>last.time)bars.push(bar)
        else if(market&&!isTickTimeframe(market.timeframe)&&!isPriceChart(market.chartStyle)){
          const index=bars.findIndex(candidate=>candidate.time===bar.time)
          if(index>=0)bars[index]=bar
        }
      }
      if(market)setPinePrimaryBars(market.symbol,market.timeframe,bars,market.chartStyle)
      const sourceSession=session as ExecutionSession&{notifySource?:(update:any)=>Promise<void>}
      if(data.source&&sourceSession?.notifySource)await sourceSession.notifySource(data.source)
      else await session?.notifyBars(data.reason)
      await done
    }else if(data.type==='update'){const done=completion();await session?.update(data.inputs,data.props);await done}
    else if(data.type==='range'){const done=completion();await session?.setVisibleRange(data.range);await done}
    else if(data.type==='context')send({type:'context',id:data.id,value:await session?.getContext?.(data.select)??null})
    else if(data.type==='fetchResult'){
      const promise=fetches.get(data.id);fetches.delete(data.id)
      if(data.error)promise?.reject(Object.assign(new Error(data.error),{invalidSymbol:data.invalidSymbol,status:data.status}));else promise?.resolve(data.bars)
    }else if(data.type==='stop'){session?.stop();close()}
  }catch(error){const location=error as {line?:number;column?:number};send({type:'error',message:error instanceof Error?error.message:String(error),line:location?.line,column:location?.column});finish()}
}
self.onmessage=({data})=>{
  if(data.type==='execute')replaying=Number.isFinite(data.clock)
  // History fetch replies must pass the queue to unblock the calculation awaiting them.
  if(['execute','bars','update','range'].includes(data.type))queue=queue.then(()=>handle(data))
  else void handle(data)
}
