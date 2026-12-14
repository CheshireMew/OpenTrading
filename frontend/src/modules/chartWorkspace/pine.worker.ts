import { PineEngine } from '@luxalgo/vela-pinets'
import type { ExecutionSession, PreparedScript, ExecutionRequest,ExecutionHandlers } from '@luxalgo/vela/plugin'
import { PINE_ENGINE_VERSION } from './pineCompatibility.mjs'
import { Indicator } from 'pinets'
import {setPineLibrarySources} from './pineLibraries.mjs'
import {pineLibraryTitle} from './pineLibrarySyntax.mjs'
import {createPineChartSession} from './pineChartHistory.mjs'
import {isMomentumStudy} from './momentumMinutes.mjs'
import {isTickTimeframe} from './intervals.mjs'
import {isPriceChart} from './priceChartTypes'
import {PineBarReceiver,PinePlotTransfer} from './pineTransfer'
import { installPineRuntimeCompat,setPinePrimaryBars,updatePinePrimaryBar,setPineSymbolCatalog,setPineReplayTime } from './pineRuntimeCompat.mjs'
import {historyIndex} from './indicatorHistory.mjs'
installPineRuntimeCompat()

// This worker imports the same pinned PineTS as the Node worker. The addon ships
// a prebuilt worker with a separately embedded runtime; do not use that bundle.
const engine=new PineEngine()
const barReceiver=new PineBarReceiver(),plots=new PinePlotTransfer()
let prepared:PreparedScript,session:ExecutionSession|undefined,bars:ExecutionRequest['bars']=[]
let market:ExecutionRequest['market']|undefined
let fetchId=0
const fetches=new Map<number,{resolve:(bars:any)=>void;reject:(e:Error)=>void}>()
const send=(value:unknown)=>postMessage(value)
let replaying=false,replayClock:number|undefined,queue=Promise.resolve(),complete:(()=>void)|undefined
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
      replayClock=data.clock;setPineReplayTime(data.clock)
      setPineSymbolCatalog(JSON.parse(data.catalogJson))
      bars=data.request.bars
      market=data.request.market;setPinePrimaryBars(market!.symbol,market!.timeframe,bars,market!.chartStyle)
      const request={...data.request,prepared,getBars:()=>bars,replayClock:()=>replayClock,fetchSeries:data.fetchSeriesAvailable?(...args:any[])=>new Promise((resolve,reject)=>{
        const id=++fetchId;fetches.set(id,{resolve,reject});send({type:'fetch',id,args})
      }):undefined}
      const handlers:ExecutionHandlers={onModel:model=>send({type:'model',...plots.pack(model)}),onError:error=>{send({type:'error',message:error.message});finish()},
        onWarning:warning=>send({type:'warning',warning}),onAlert:alert=>send({type:'alert',alert}),onDone:()=>{send({type:'done'});finish()}}
      const momentum=isMomentumStudy(data.request.prepared.token.source)
      const windowed=(!replaying||momentum)&&!isTickTimeframe(request.market.timeframe)&&!isPriceChart(request.market.chartStyle)
      session=windowed?createPineChartSession(engine,request,handlers,{source:data.request.prepared.token.source}):engine.execute(request,handlers)
      await done
    }else if(data.type==='bars'){
      const done=completion()
      const moved=replaying&&data.clock!==replayClock
      replayClock=data.clock;setPineReplayTime(data.clock)
      if(data.full){
        bars=data.bars
        if(market)setPinePrimaryBars(market.symbol,market.timeframe,bars,market.chartStyle)
      }else for(const bar of data.bars){
        const last=bars[bars.length-1]
        if(last&&last.time===bar.time)bars[bars.length-1]=bar
        else if(!last||bar.time>last.time)bars.push(bar)
        else if(market&&!isTickTimeframe(market.timeframe)&&!isPriceChart(market.chartStyle)){
          const index=historyIndex(bars,bar.time)
          if(bars[index]?.time!==bar.time)continue
          bars[index]=bar
        }else continue
        updatePinePrimaryBar(bar)
      }
      const sourceSession=session as ExecutionSession&{notifySource?:(update:any)=>Promise<void>;notifyBars:(reason?:string,changedFrom?:number)=>Promise<void>}
      if(data.source&&sourceSession?.notifySource)await sourceSession.notifySource(data.source)
      else if(sourceSession?.notifySource){
        const changedFrom=data.full?-Infinity:data.bars.reduce((first:number,bar:{time:number})=>Math.min(first,bar.time),Infinity)
        await sourceSession.notifyBars(moved?'replay':data.reason,changedFrom)
      }else await session?.notifyBars(data.reason)
      await done
    }else if(data.type==='update'){const done=completion();await session?.update(data.inputs,data.props);await done}
    else if(data.type==='range'){const done=completion();await session?.setVisibleRange(data.range);await done}
    else if(data.type==='context')send({type:'context',id:data.id,value:await session?.getContext?.(data.select)??null})
    else if(data.type==='fetchResult'){
      const promise=fetches.get(data.id);fetches.delete(data.id)
      if(data.error)promise?.reject(Object.assign(new Error(data.error),{invalidSymbol:data.invalidSymbol,status:data.status}));else promise?.resolve(barReceiver.unpack(data.bars,data.spans))
    }else if(data.type==='stop'){session?.stop();close()}
  }catch(error){const location=error as {line?:number;column?:number};send({type:'error',message:error instanceof Error?error.message:String(error),line:location?.line,column:location?.column});finish()}
}
self.onmessage=({data})=>{
  if(data.type==='execute')replaying=Number.isFinite(data.clock)
  // History fetch replies must pass the queue to unblock the calculation awaiting them.
  if(['execute','bars','update','range'].includes(data.type))queue=queue.then(()=>handle(data))
  else void handle(data)
}
