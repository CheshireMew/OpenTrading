import type {BarRange,OHLCV} from '@luxalgo/vela'
import type {ChartTickBar,ChartTickBars} from './generatedContracts'
import {tickTimeframes,isTickTimeframe} from './intervals.mjs'
import {validateTickBar} from './tickData.mjs'
export {validateTickBar} from './tickData.mjs'

export const TICK_PERIODS=tickTimeframes
export const isTickPeriod=isTickTimeframe
export type TickRange=BarRange&{beforeKey?:string}
type Repair={abort:AbortController;pending:Map<string,ChartTickBar>;timer?:ReturnType<typeof setTimeout>;failures:number}
type Entry={symbol:string;timeframe:typeof TICK_PERIODS[number];bars:Map<string,ChartTickBar>;delivered?:ChartTickBar;exhausted:boolean;repair?:Repair}
type Fetch=(query:{symbol:string;timeframe:typeof TICK_PERIODS[number];limit:number;before?:string;end?:number},signal:AbortSignal)=>Promise<ChartTickBars>
const id=(bar:ChartTickBar)=>BigInt(bar.firstTradeId),tail=(bar:ChartTickBar)=>BigInt(bar.lastTradeId)
const ordered=(bars:Iterable<ChartTickBar>)=>[...bars].sort((a,b)=>id(a)<id(b)?-1:id(a)>id(b)?1:0)
const cursor=(key:string)=>{const match=/^tick:\d+:(\d+):(1|10|100|1000)$/.exec(key);if(!match)throw Error('Invalid tick cursor');return match[1]!}

/** Venue IDs own identity and continuity. Timestamps remain real, including ties. */
export class TickSeries {
  private entries=new Map<string,Entry>()
  private requests=new Set<AbortController>()
  private closed=false
  constructor(private fetch:Fetch,private publish:(key:string,bar:ChartTickBar)=>void,private failure:(key:string,cause:unknown)=>void,private recovered:(key:string)=>void=()=>{}){}
  private entry(symbol:string,timeframe:typeof TICK_PERIODS[number]){
    const key=JSON.stringify([symbol,timeframe]);let entry=this.entries.get(key)
    if(!entry){entry={symbol,timeframe,bars:new Map(),exhausted:false};this.entries.set(key,entry)}
    this.entries.delete(key);this.entries.set(key,entry)
    return {key,entry}
  }
  private merge(entry:Entry,bars:readonly ChartTickBar[]){
    for(const value of bars){
      const bar=validateTickBar(value,entry.timeframe),old=entry.bars.get(bar.key)
      if(old&&(tail(old)>tail(bar)||old.closed&&!bar.closed))continue
      entry.bars.set(bar.key,{...bar})
    }
    if(entry.bars.size>40000){for(const bar of ordered(entry.bars.values()).slice(0,entry.bars.size-40000))entry.bars.delete(bar.key);entry.exhausted=false}
    let total=[...this.entries.values()].reduce((sum,item)=>sum+item.bars.size,0)
    for(const item of this.entries.values()){
      if(total<=40000)break
      if(item===entry)continue
      const remove=ordered(item.bars.values()).slice(0,Math.min(item.bars.size-1,total-40000))
      for(const bar of remove)item.bars.delete(bar.key)
      total-=remove.length;if(remove.length)item.exhausted=false
    }
    while(this.entries.size>64){const oldest=this.entries.keys().next().value!;this.cancel(oldest);this.entries.delete(oldest)}
  }
  private snapshot(entry:Entry,range:TickRange={},limit=40000){
    const before=range.beforeKey?BigInt(cursor(range.beforeKey)):undefined
    const bars=ordered(entry.bars.values()).filter(bar=>(before===undefined||id(bar)<before)&&(range.from===undefined||bar.time>=range.from)&&(range.to===undefined||!!range.beforeKey||bar.time<=range.to))
    let start=bars.length-1
    while(start>0&&tail(bars[start-1]!)+1n===id(bars[start]!))start--
    return bars.slice(Math.max(0,start)).slice(-limit)
  }
  async load(symbol:string,timeframe:typeof TICK_PERIODS[number],range:TickRange={},signal?:AbortSignal,onBatch?:(bars:OHLCV[])=>void){
    const {entry}=this.entry(symbol,timeframe),abort=new AbortController(),stop=()=>abort.abort(signal?.reason)
    signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();this.requests.add(abort)
    const target=Math.min(40000,Math.max(1,range.limit??(range.from===undefined?1000:40000))),size=Number(timeframe.slice(0,-1)),pageSize=size>=1000?64:size>=100?200:1000
    let before=range.beforeKey?cursor(range.beforeKey):undefined,end=range.to!==undefined&&range.to<Date.now()-2000?Math.floor(range.to)+1:undefined,received=0,previous:string|undefined
    const boundary=before?BigInt(before):undefined
    const output=()=>this.snapshot(entry,range,target)
    try{
      if(onBatch&&!range.beforeKey&&range.to===undefined){const cached=output();if(cached.length)onBatch(cached)}
      while(received<target){
        if(this.closed||abort.signal.aborted)throw abort.signal.reason??new DOMException('Chart disposed','AbortError')
        const result=await this.fetch({symbol,timeframe,limit:Math.min(target-received,pageSize,received===0&&onBatch?size>=1000?16:200:pageSize),...(before!==undefined?{before}:end!==undefined?{end}:{})},abort.signal)
        if(abort.signal.aborted)throw abort.signal.reason
        let prior:ChartTickBar|undefined
        for(const value of result.bars){const bar=validateTickBar(value,timeframe);if(prior&&tail(prior)+1n!==id(bar))throw Error('Individual-trade history contains a gap');prior=bar}
        if(before!==undefined&&result.bars.some(bar=>tail(bar)>=BigInt(before!)))throw Error('Individual-trade cursor did not advance')
        this.merge(entry,result.bars);entry.exhausted||=result.history_exhausted===true
        received+=result.bars.length
        const current=output()
        if(!range.beforeKey&&range.to===undefined&&current.length){const last=current[current.length-1]!;if(!entry.delivered||id(last)>=id(entry.delivered))entry.delivered=last}
        if(onBatch&&current.length)onBatch(current)
        if(result.history_exhausted||!result.bars.length||!result.next_before||range.from!==undefined&&result.bars[0]!.time<range.from)break
        if(previous===result.next_before||before!==undefined&&BigInt(result.next_before)>=BigInt(before))throw Error('Individual-trade cursor did not advance')
        previous=before=result.next_before;end=undefined
      }
      const bars=output()
      if(boundary===undefined&&range.to===undefined&&bars.length){const last=bars[bars.length-1]!;if(!entry.delivered||id(last)>=id(entry.delivered))entry.delivered=last}
      return bars
    }finally{this.requests.delete(abort);signal?.removeEventListener('abort',stop)}
  }
  receive(symbol:string,timeframe:typeof TICK_PERIODS[number],value:unknown){
    const {key,entry}=this.entry(symbol,timeframe),bar=validateTickBar(value,timeframe),last=entry.delivered
    const old=entry.bars.get(bar.key)
    if(old&&(tail(old)>tail(bar)||tail(old)===tail(bar)&&old.closed===bar.closed))return
    this.merge(entry,[bar])
    if(entry.repair){entry.repair.pending.set(bar.key,bar);while(entry.repair.pending.size>40000)entry.repair.pending.delete(entry.repair.pending.keys().next().value!);return}
    if(last&&id(bar)>id(last)&&(id(bar)>tail(last)+1n||!last.closed)){
      this.repair(key);(entry.repair as Repair|undefined)?.pending.set(bar.key,bar);return
    }
    const accepted=entry.bars.get(bar.key)!
    this.publish(key,accepted)
    if(!last||id(accepted)>=id(last))entry.delivered=accepted
  }
  repair(key:string){
    const entry=this.entries.get(key)
    if(!entry?.delivered||entry.repair||this.closed)return
    entry.repair={abort:new AbortController(),pending:new Map(),failures:0}
    void this.performRepair(key,entry,entry.repair)
  }
  private async performRepair(key:string,entry:Entry,repair:Repair){
    const active=()=>!this.closed&&!repair.abort.signal.aborted&&entry.repair===repair
    const base=entry.delivered!
    try{
      let before:string|undefined,received=0,reached=false
      while(active()&&received<40000){
        const result=await this.fetch({symbol:entry.symbol,timeframe:entry.timeframe,limit:entry.timeframe==='1000T'?64:1000,...(before?{before}:{})},repair.abort.signal)
        if(!active())return
        this.merge(entry,result.bars);received+=result.bars.length
        if(result.bars.length&&id(result.bars[0]!)<=id(base)){reached=true;break}
        if(!result.next_before||!result.bars.length||before&&BigInt(result.next_before)>=BigInt(before))break
        before=result.next_before
      }
      if(!active())return
      if(!reached)throw Error('The missing individual trades are not available yet')
      this.merge(entry,[...repair.pending.values()])
      const bars=this.snapshot(entry).filter(bar=>id(bar)>=id(base))
      if(!bars.length||id(bars[0]!)!==id(base))throw Error('Individual-trade repair contains a gap')
      for(const bar of bars){if(!active())return;this.publish(key,bar);entry.delivered=bar}
      entry.repair=undefined;this.recovered(key)
    }catch(cause){
      if(!active())return
      this.failure(key,cause);repair.failures++
      repair.timer=setTimeout(()=>void this.performRepair(key,entry,repair),Math.min(30000,1500*2**Math.min(repair.failures,4)))
    }
  }
  cancel(key:string){const entry=this.entries.get(key);if(entry?.repair){clearTimeout(entry.repair.timer);entry.repair.abort.abort();entry.repair=undefined}}
  pause(){for(const key of this.entries.keys())this.cancel(key);for(const abort of this.requests)abort.abort()}
  destroy(){this.closed=true;this.pause();for(const abort of this.requests)abort.abort();this.requests.clear();this.entries.clear()}
}
