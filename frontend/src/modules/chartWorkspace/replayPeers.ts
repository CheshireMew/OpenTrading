import type {BarRange,DataProvider,OHLCV,Vela} from '@luxalgo/vela'
import type {ChartCell,VelaWorkspace} from '@luxalgo/vela/workspace'
import type {ChartBar,ChartSymbol} from './api'
import {fromVela,timeframes,velaSymbol} from './provider'
import {aggregateMinute,periodStart} from './replayModel'
import {replaySourceTimeframe} from './intervals.mjs'

type Peer={cell:ChartCell;chart:Vela;info:ChartSymbol;timeframe:string;base:string;history:ChartBar[];buffer:ChartBar[];offset:number;next:number;listeners:Set<(bar:OHLCV)=>void>;pulses:Set<(time:number)=>void>;providerName:string}

/** One clock, independent market histories. Buffered future bars never enter a
 * provider response or indicator until the owner clock reaches their close. */
export function createReplayPeers(deps:{
  workspace:()=>VelaWorkspace|undefined;symbols:()=>ChartSymbol[];owner:()=>Vela|undefined;now:()=>number;active:()=>boolean;enabled:()=>boolean
  view:(info:ChartSymbol,timeframe:string,time:number,signal:AbortSignal)=>Promise<ChartBar[]>
  bounds?:(info:ChartSymbol,timeframe:string,time:number,signal:AbortSignal)=>Promise<{time:number;closeTime:number}|undefined>
  chunk:(info:ChartSymbol,timeframe:string,cursor:number,signal:AbortSignal)=>Promise<{bars:ChartBar[];nextStart?:number;exhausted?:boolean}>
  past:(info:ChartSymbol,timeframe:string,range:BarRange,signal:AbortSignal)=>Promise<ChartBar[]>
}) {
  const peers=new Map<Vela,Peer>()
  let generation=0,abort=new AbortController(),disposed=false,sequence=0
  const offset=(info:ChartSymbol,tf:string)=>Number((info.metadata?.candle_offset_ms as Record<string,number>|undefined)?.[tf])||0
  async function release(peer:Peer,live=true){
    peers.delete(peer.chart);peer.listeners.clear()
    try{
      if(peer.chart!==deps.owner())peer.chart.renderer.setWallClock(null)
      if(live)await peer.chart.setMarket({symbol:velaSymbol(peer.info.id),data:undefined})
      peer.chart.data.unregisterProvider?.(peer.providerName)
    }catch{ /* A smaller layout may already have destroyed this cell. */ }
  }
  async function reconcile(){
    if(disposed||!deps.active())return
    const epoch=++generation;const signal=abort.signal
    const cells=deps.enabled()?deps.workspace()?.cells().filter(cell=>cell.chart!==deps.owner())??[]:[]
    for(const peer of [...peers.values()])if(!cells.some(cell=>cell.chart===peer.chart))await release(peer,peer.chart!==deps.owner())
    const attach=async(cell:ChartCell)=>{
      if(epoch!==generation||signal.aborted)return
      const info=deps.symbols().find(info=>info.id===fromVela(cell.symbol)),tf=timeframes[cell.timeframe]??cell.timeframe
      if(!info)throw new Error(`Replay symbol unavailable: ${fromVela(cell.symbol)}`)
      const existing=peers.get(cell.chart)
      if(existing&&existing.info.id===info.id&&existing.timeframe===tf)return
      if(existing)await release(existing,false)
      const base=replaySourceTimeframe(info),history=await deps.view(info,tf,deps.now(),signal)
      if(epoch!==generation||signal.aborted||disposed)return
      const peer:Peer={cell,chart:cell.chart,info,timeframe:tf,base,history,buffer:[],offset:0,next:periodStart(deps.now(),base),listeners:new Set(),pulses:new Set(),providerName:'replay'+Date.now()+(++sequence)}
      const provider:DataProvider={
        getSymbolInfo:async()=>({...peer.info.metadata,ticker:peer.info.symbol,tickerid:velaSymbol(peer.info.id),currency:peer.info.currency,timezone:peer.info.timezone,session:peer.info.session}),
        listSymbols:async()=>deps.symbols().map(s=>({ticker:s.id,description:s.name})),
        getBars:async(_ticker,_tf,range)=>{
          if(fromVela(_ticker)!==peer.info.id||(timeframes[_tf]??_tf)!==peer.timeframe)return []
          if(range.to!==undefined&&range.to<peer.history[0]!.time){
            const older=await deps.past(peer.info,peer.timeframe,range,abort.signal)
            if(peers.get(peer.chart)!==peer||abort.signal.aborted)return []
            peer.history=[...new Map([...older,...peer.history].map(bar=>[bar.time,bar])).values()].sort((a,b)=>a.time-b.time)
          }
          const rows=peer.history.filter(bar=>bar.time<=deps.now()&&(range.from===undefined||bar.time>=range.from)&&(range.to===undefined||bar.time<=range.to))
          return range.limit?rows.slice(-range.limit):rows
        },
        subscribe:(_ticker,_tf,callback)=>{peer.listeners.add(callback);return()=>{peer.listeners.delete(callback)}},
      }
      peers.set(cell.chart,peer)
      cell.chart.data.registerProvider(peer.providerName,provider)
      await cell.chart.data.ready()
      cell.chart.renderer.setWallClock({onTick:callback=>{peer.pulses.add(callback);callback(deps.now());return()=>{peer.pulses.delete(callback)}}})
      await cell.chart.setMarket({symbol:peer.providerName+':'+info.id,data:undefined})
    }
    // Bound simultaneous market reads when using larger layouts.
    let index=0
    await Promise.all(Array.from({length:Math.min(3,cells.length)},async()=>{while(index<cells.length)await attach(cells[index++]!)}))
  }
  function prepare(time:number){return peers.size?preparePeers(time):()=>{}}
  async function preparePeers(time:number){
    const epoch=generation,signal=abort.signal
    const plans=await Promise.all([...peers.values()].map(async peer=>{
      let buffer=peer.buffer,position=peer.offset,cursor=peer.next
      const revealed:ChartBar[]=[]
      while(!signal.aborted){
        let bar=buffer[position]
        if(!bar){
          if(cursor>=time)break
          const chunk=await deps.chunk(peer.info,peer.base,cursor,signal)
          if(epoch!==generation||signal.aborted)throw new DOMException('Replay changed','AbortError')
          buffer=[...buffer,...chunk.bars]
          cursor=chunk.nextStart??chunk.bars[chunk.bars.length-1]?.closeTime??(chunk.exhausted?time:cursor)
          peer.buffer=buffer;peer.next=cursor
          bar=buffer[position]
          if(!bar){if(cursor<time&&chunk.nextStart!=null)continue;if(chunk.exhausted)break;throw new Error('Replay market history is incomplete')}
        }
        if(bar.closeTime>time)break
        revealed.push(bar);position++
      }
      const bounds=['stock','etf'].includes(peer.info.market)&&/[dwM]$/.test(peer.timeframe)?await Promise.all(revealed.map(bar=>deps.bounds?.(peer.info,peer.timeframe,bar.time,signal))):[]
      return {peer,buffer,position,cursor,revealed,bounds}
    }))
    return ()=>{
      if(epoch!==generation||signal.aborted)return
      for(const {peer,buffer,position,cursor,revealed,bounds} of plans){
        peer.buffer=buffer.slice(position);peer.offset=0;peer.next=cursor
        for(const [index,bar] of revealed.entries()){
          const previous=peer.history[peer.history.length-1],next=aggregateMinute(previous,bar,peer.timeframe,offset(peer.info,peer.timeframe),bounds[index])
          if(previous?.time===next.time)peer.history[peer.history.length-1]=next;else peer.history.push(next)
          for(const callback of peer.listeners)callback(next)
        }
        for(const callback of peer.pulses)callback(time)
      }
    }
  }
  async function clear(live=true){generation++;abort.abort();abort=new AbortController();for(const peer of [...peers.values()])await release(peer,live)}
  return {reconcile,prepare,clear,has:(chart:Vela)=>peers.has(chart),async dispose(){disposed=true;await clear(false)}}
}
