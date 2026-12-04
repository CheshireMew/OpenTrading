import type {SeriesDataEngine,SeriesDataEngineHost} from '@luxalgo/vela/plugin'
import type {OHLCV,DataControl} from '@luxalgo/vela'
import {chartApi,type ChartBar,type ChartTickBar,type ChartSymbol,type NativeFootprint,type FootprintWindow} from './api'
import {fromVela,type OpenTradingProvider} from './provider'
import {backendTimeframe,isTickTimeframe,periodDuration,periodEnd} from './intervals.mjs'
import {loadPineTickBars} from './tickData.mjs'
import {volumeProfileRuntime} from './volumeProfile'
import {sharedMarketStream} from './marketStream'
import {footprintSourceTimeframes} from './footprintSources.mjs'
import {classifyFootprintBars,estimatedFootprint,finishFootprint,footprintIdentity,footprintRowTicks,footprintSettings,mergeNativeFootprint,validateNativeFootprint,type Footprint,type FootprintOptions} from './footprint.mjs'

export type FootprintStatus={loading:boolean;error?:string;partial:boolean;sessionPartial?:boolean;sources:string[];calculation:'aggregated'|'ticks';ticksPerRow:number}
export type FootprintData={active:boolean;revision:number;footprints:Map<string,Footprint>;settings:Required<FootprintOptions>;status:FootprintStatus;onFrame:(bars:readonly OHLCV[],from:number,to:number)=>void;retry:()=>void}
type Samples={bars:Map<number,ChartBar>;live:Map<number,ChartBar>;from:number;to:number;exhausted:boolean}
const channels=new WeakMap<DataControl,{source?:FootprintData;listeners:Set<()=>void>}>()
export function footprintChannel(data:DataControl){let channel=channels.get(data);if(!channel){channel={listeners:new Set()};channels.set(data,channel)}return channel}
const stamp=(bar:ChartBar&{key?:string;lastTradeId?:string})=>JSON.stringify([bar.key,bar.time,bar.closeTime,bar.open,bar.high,bar.low,bar.close,bar.volume,bar.closed,bar.lastTradeId])
const abortError=(error:unknown)=>error instanceof DOMException&&error.name==='AbortError'
const dayOf=(time:number)=>Math.floor(time/86400000)*86400000
function range<T>(rows:T[],from:number|bigint,to:number|bigint,first:(row:T)=>number|bigint,last=first){
  let low=0,high=rows.length
  while(low<high){const middle=(low+high)>>>1;if(first(rows[middle]!)<from)low=middle+1;else high=middle}
  const start=low;high=rows.length
  while(low<high){const middle=(low+high)>>>1;if(last(rows[middle]!)<=to)low=middle+1;else high=middle}
  return rows.slice(start,low)
}

/** One style engine owns requests and subscriptions; the chart owns its OHLC bars. */
export class FootprintEngine implements SeriesDataEngine{
  private host?:SeriesDataEngineHost
  private info?:ChartSymbol
  private settings=footprintSettings()
  private active=false
  private stopped=false
  private abort?:AbortController
  private timer?:ReturnType<typeof setTimeout>
  private releases=new Map<string,()=>void>()
  private generation=0
  private dirty=false
  private desired=''
  private target:ChartBar[]=[]
  private viewport={from:0,to:Infinity}
  private samples=new Map<string,Samples>()
  private tickSamples:ChartTickBar[]=[]
  private native=new Map<string,NativeFootprint>()
  private computed=new Map<string,string>()
  private footprints=new Map<string,Footprint>()
  private sessions=new Map<number,{anchor:string;delta:number;complete:boolean}>()
  private rowTicks?:number
  private refreshRowSize=false
  private revision=0
  private retryAt=0
  private runtime?:ReturnType<typeof volumeProfileRuntime>
  private status:FootprintStatus={loading:false,partial:false,sources:[],calculation:'aggregated',ticksPerRow:1}
  private data:FootprintData={active:false,revision:0,footprints:this.footprints,settings:this.settings,status:this.status,onFrame:(bars,from,to)=>this.frame(bars,from,to),retry:()=>{this.status.error=undefined;this.retryAt=0;this.dirty=true;this.schedule()}}
  private activity=()=>{if(this.runtime?.paused)this.cancel();else if(this.active){this.desired='';this.dirty=true;this.schedule()}}
  start(host:SeriesDataEngineHost){
    this.host=host;this.runtime=volumeProfileRuntime(host.data);this.runtime.actions.add(this.activity);this.active=true
    const bars=host.bars();this.frame(bars,Math.max(0,bars.length-60),bars.length-1);this.publish();this.schedule()
  }
  suspend(){this.active=false;this.cancel();this.publish()}
  resume(){if(this.stopped)return;this.active=true;this.refreshRowSize=this.settings.rowSize==='auto';this.desired='';this.dirty=true;if(this.host)this.frame(this.host.bars(),this.viewport.from,this.viewport.to);this.publish();this.schedule()}
  stop(){this.stopped=true;this.active=false;this.cancel();this.runtime?.actions.delete(this.activity);this.footprints.clear();this.native.clear();this.samples.clear();this.tickSamples=[];this.publish()}
  onViewport(){if(this.active)this.schedule()}
  onSettings(values:Record<string,unknown>){
    try{
      const next=footprintSettings(values as FootprintOptions),key=(options:Required<FootprintOptions>)=>JSON.stringify([options.calculation,options.rowSize,options.ticksPerRow,options.atrLength,options.maxTicks])
      const changed=key(next)!==key(this.settings);this.settings=next
      if(changed){this.cancel();this.rowTicks=undefined;this.native.clear();this.computed.clear();this.footprints.clear();this.sessions.clear()}
      else{
        const bars=new Map((this.host?.bars() as ChartBar[]|undefined??[]).map(bar=>[footprintIdentity(bar),bar]))
        for(const [id,footprint] of this.footprints){const bar=bars.get(id);if(bar)this.footprints.set(id,finishFootprint(footprint,bar,next))}
      }
      this.status.error=undefined;this.retryAt=0;this.desired='';this.dirty=true;this.publish();this.schedule()
    }catch(error){this.status.error=error instanceof Error?error.message:String(error);this.publish()}
  }
  private cancel(){this.generation++;this.abort?.abort();this.abort=undefined;clearTimeout(this.timer);this.timer=undefined;for(const release of this.releases.values())release();this.releases.clear();this.status.loading=false}
  private enabled(){return this.active&&!this.stopped&&!this.runtime?.paused}
  private clock(){return /^replay\d*:/.test(this.host?.symbol??'')?this.runtime?.replayTime?.()??0:Date.now()}
  private frame(raw:readonly OHLCV[],from:number,to:number){
    if(!this.active||!raw.length)return
    this.viewport={from,to}
    const bars=raw as readonly ChartBar[],tf=backendTimeframe(this.host?.timeframe??'60')
    const selected=bars.slice(Math.max(0,Math.floor(from)-1),Math.min(bars.length,Math.ceil(to)+2)).slice(-100).map(bar=>({...bar,closeTime:bar.closeTime??(isTickTimeframe(tf)?bar.time:periodEnd(bar.time,tf))})).filter(bar=>bar.time<=this.clock())
    const key=JSON.stringify([selected.map(stamp),this.revision,this.clock()===0])
    if(key===this.desired)return
    this.desired=key;this.target=selected;this.dirty=true;this.schedule()
  }
  private schedule(){
    if(!this.enabled()||!this.host||this.timer||this.abort||!this.target.length||this.status.error&&(!this.dirty||Date.now()<this.retryAt))return
    this.timer=setTimeout(()=>{this.timer=undefined;void this.load()},120)
  }
  private publish(){
    if(!this.host)return
    this.data.active=this.active;this.data.settings=this.settings;this.data.status=this.status
    this.data.revision++
    const channel=footprintChannel(this.host.data);channel.source=this.data
    this.host.pushData(this.data)
    for(const listener of channel.listeners)listener()
    this.host.pushPending(this.status.loading&&this.target.length?[[this.target[0]!.time,this.target[this.target.length-1]!.closeTime]]:[])
  }
  private async follow(tf:string){
    if(this.releases.has(tf)||!this.host||!this.info||/^replay\d*:/.test(this.host.symbol)||!this.host.live||!this.enabled())return
    if(tf==='@ticks')this.releases.set(tf,sharedMarketStream.subscribe(this.info.id,'1000T',{bar:()=>{this.revision++;this.dirty=true;this.schedule()},status(){},reset:()=>{this.native.clear();this.computed.clear();this.desired='';this.revision++;this.dirty=true;this.schedule()}}))
    else{
      const provider=this.host.data.providerInstance('opentrading') as OpenTradingProvider|undefined
      if(provider)this.releases.set(tf,provider.subscribe(this.info.id,tf,bar=>{
        const entry=this.samples.get(tf);if(!entry)return
        entry.bars.set(bar.time,bar as ChartBar);entry.live.set(bar.time,bar as ChartBar)
        while(entry.live.size>1000)entry.live.delete(entry.live.keys().next().value!)
        this.revision++;this.desired='';this.dirty=true;this.schedule()
      }))
    }
  }
  private async load(){
    if(!this.enabled()||!this.host||this.abort||!this.target.length)return
    const abort=this.abort=new AbortController(),generation=this.generation,target=this.target.map(bar=>({...bar}));this.dirty=false;this.status.loading=true;this.publish()
    try{
      const provider=this.host.data.providerInstance('opentrading') as OpenTradingProvider|undefined
      if(!this.info){if(!provider)throw Error('footprintUnavailable');this.info=await provider.resolve(this.host.symbol)}
      if(!this.enabled()||abort.signal.aborted)return
      if(this.settings.calculation==='aggregated'&&this.host.bars().every(bar=>(bar.volume??0)===0))throw Error('footprintNoVolume')
      if(this.rowTicks===undefined||this.refreshRowSize){
        const ticks=footprintRowTicks(this.host.bars() as ChartBar[],Number(this.info.metadata?.mintick),this.settings)
        if(this.rowTicks!==undefined&&ticks!==this.rowTicks){this.native.clear();this.computed.clear();this.footprints.clear()}
        this.rowTicks=ticks;this.refreshRowSize=false
      }
      this.status={...this.status,calculation:this.settings.calculation,ticksPerRow:this.rowTicks,error:undefined}
      if(this.settings.calculation==='ticks')await this.loadNative(target,abort.signal)
      else await this.loadEstimated(target,abort.signal)
      if(!this.enabled()||abort.signal.aborted||generation!==this.generation)return
      this.status.partial=target.some(bar=>!this.footprints.get(footprintIdentity(bar))?.complete)
      this.cumulative(target)
      this.status.sessionPartial=this.extended()&&target.some(bar=>!this.footprints.get(footprintIdentity(bar))?.sessionComplete)
      const identities=new Set((this.host.bars() as ChartBar[]).map(footprintIdentity))
      for(const key of this.footprints.keys())if(!identities.has(key)){this.footprints.delete(key);this.native.delete(key);this.computed.delete(key)}
      if(target.reduce((sum,bar)=>sum+(this.footprints.get(footprintIdentity(bar))?.rows.length??0),0)>40000)throw Error('footprintTooManyRows')
      let cells=[...this.footprints.values()].reduce((sum,item)=>sum+item.rows.length,0)
      const visible=new Set(target.map(footprintIdentity))
      for(const [key,item] of this.footprints){if(this.footprints.size<=2000&&cells<=60000)break;if(visible.has(key))continue;cells-=item.rows.length;this.footprints.delete(key);this.native.delete(key);this.computed.delete(key)}
    }catch(error){if(!abort.signal.aborted&&!abortError(error)&&generation===this.generation){this.status.error=error instanceof Error?error.message:String(error);this.retryAt=Date.now()+5000}}
    finally{
      if(this.abort===abort)this.abort=undefined
      if(generation===this.generation){if(!this.dirty)this.desired=JSON.stringify([this.target.map(stamp),this.revision,this.clock()===0]);this.status.loading=false;this.publish();if(this.dirty)this.schedule()}
    }
  }
  private async loadNative(target:ChartBar[],signal:AbortSignal){
    const info=this.info!,tf=backendTimeframe(this.host!.timeframe)
    if(info.exchange!=='binance'||info.market!=='spot'||!isTickTimeframe(tf)&&periodDuration(tf)>86400000)throw Error('footprintTicksUnavailable')
    await this.follow('@ticks')
    const anchors=new Map<number,string>()
    for(const bar of target)if(!anchors.has(dayOf(bar.time)))anchors.set(dayOf(bar.time),footprintIdentity(bar))
    const includeSession=this.extended()&&(isTickTimeframe(tf)||periodDuration(tf)<86400000)&&[...anchors].some(([day,anchor])=>this.sessions.get(day)?.anchor!==anchor)
    const windows:FootprintWindow[]=[],selected:ChartBar[]=[]
    for(const bar of target){
      const key=footprintIdentity(bar),previous=this.native.get(key),changed=this.computed.get(key)!==stamp(bar)
      const anchor=includeSession&&anchors.get(dayOf(bar.time))===key
      if(previous&&bar.closed&&!changed&&!anchor)continue
      const tick=bar as ChartBar&{firstTradeId?:string;lastTradeId?:string}
      const after=previous?.lastTradeId&&(!tick.lastTradeId||BigInt(tick.lastTradeId)>BigInt(previous.lastTradeId)||anchor)?previous.lastTradeId:undefined
      windows.push({key,time:bar.time,closeTime:bar.closeTime,...(tick.firstTradeId?{firstTradeId:tick.firstTradeId,lastTradeId:tick.lastTradeId}:{}),...(after?{after}:{})});selected.push(bar)
    }
    if(windows.length){
      const response=await chartApi.footprints({symbol:info.id,windows,ticks_per_row:this.rowTicks!,max_ticks:this.settings.maxTicks,cutoff:this.clock(),include_session:includeSession},signal)
      if(signal.aborted)return
      if(response.symbol?.id!==info.id||response.footprints.length!==selected.length)throw Error('footprintInvalidSource')
      for(const [index,value] of response.footprints.entries()){
        validateNativeFootprint(value)
        const bar=selected[index],step=Number(info.metadata?.mintick)*this.rowTicks!;if(!bar||value.key!==footprintIdentity(bar)||value.time!==bar.time||Math.abs(value.rowSize-step)>step*1e-12)throw Error('footprintInvalidSource')
        const key=footprintIdentity(bar),merged=mergeNativeFootprint(this.native.get(key),value)
        if(bar.closed&&Math.abs((merged.buyVolume??0)+(merged.sellVolume??0)-(bar.volume??0))>Math.max(1e-8,(bar.volume??0)*1e-6))merged.complete=false
        this.native.set(key,merged);this.computed.set(key,stamp(bar));this.footprints.set(key,finishFootprint({...merged,source:response.source},bar,this.settings))
      }
      for(const session of response.sessions??[])this.sessions.set(session.sessionStart,{anchor:session.beforeKey??String(session.beforeTime),delta:session.buyVolume-session.sellVolume,complete:session.complete})
    }
    this.status.sources=['aggressor']
  }
  private bases(){
    return footprintSourceTimeframes(this.info!,this.host!.timeframe)
  }
  private async loadSamples(tf:string,from:number,to:number,signal:AbortSignal){
    let entry=this.samples.get(tf)
    if(!entry){entry={bars:new Map(),live:new Map(),from:Infinity,to:-Infinity,exhausted:false};this.samples.set(tf,entry)}
    const step=periodDuration(tf),cap=200000,minimum=Math.max(0,from-step,to-cap*step),replay=/^replay\d*:/.test(this.host!.symbol)
    const load=async(left:number,right:number)=>{
      let cursor=left
      while(cursor<right){
        if(signal.aborted)throw signal.reason
        const response=await (replay?chartApi.replayBars:chartApi.bars)({symbol:this.info!.id,timeframe:tf,start:cursor,end:right-1,limit:1000},signal)
        if(signal.aborted)throw signal.reason
        if(response.symbol?.id!==this.info!.id||backendTimeframe(response.timeframe)!==tf)throw Error('footprintInvalidSource')
        const rows=response.bars.filter(bar=>bar.time>=cursor&&bar.time<right)
        if(!rows.length){entry!.exhausted=true;break}
        for(const bar of rows){const live=entry!.live.get(bar.time);entry!.bars.set(bar.time,live&&(live.volume??0)>=(bar.volume??0)?live:bar)}
        const next=rows[rows.length-1]!.closeTime
        if(next<=cursor)throw Error('footprintSourceGap')
        cursor=next
        if(rows.length<1000)break
      }
    }
    if(entry.from===Infinity){await load(minimum,to);entry.from=minimum;entry.to=to}
    else{
      if(minimum<entry.from){await load(minimum,entry.from);entry.from=minimum}
      if(to>entry.to){await load(Math.max(entry.from,entry.to-step),to);entry.to=to}
      else if(!this.releases.has(tf)&&!replay)await load(Math.max(minimum,to-2*step),to)
    }
    if(entry.bars.size>cap){const ordered=[...entry.bars.keys()].sort((a,b)=>a-b);for(const key of ordered.slice(0,ordered.length-cap))entry.bars.delete(key);entry.from=ordered[ordered.length-cap]!}
    await this.follow(tf)
    return classifyFootprintBars([...entry.bars.values()].sort((a,b)=>a.time-b.time))
  }
  private async loadEstimated(target:ChartBar[],signal:AbortSignal){
    const tf=backendTimeframe(this.host!.timeframe),rowSize=Number(this.info!.metadata?.mintick)*this.rowTicks!,clock=this.clock(),replay=/^replay\d*:/.test(this.host!.symbol),used=new Set<string>()
    if(isTickTimeframe(tf)){
      const tail=target[target.length-1]! as ChartBar&{lastTradeId:string},head=target[0]! as ChartBar&{firstTradeId:string}
      const cap=Math.min(200000,this.settings.maxTicks),length=this.extended()?cap:Math.min(cap,Number(BigInt(tail.lastTradeId)-BigInt(head.firstTradeId)+1n)+1)
      const incremental=this.tickSamples.length&&BigInt(head.firstTradeId)>=BigInt(this.tickSamples[0]!.firstTradeId)&&BigInt(tail.lastTradeId)>=BigInt(this.tickSamples[this.tickSamples.length-1]!.lastTradeId)
      const rows=await loadPineTickBars(chartApi.tickBars,this.info!.id,'1T',{limit:length,through:tail.lastTradeId,boundary:'asof',...(incremental?{since:this.tickSamples[this.tickSamples.length-1]!.firstTradeId}:{})},signal)
      if(signal.aborted)throw signal.reason
      this.tickSamples=[...new Map([...this.tickSamples,...rows].map(bar=>[footprintIdentity(bar),bar])).values()].filter(bar=>BigInt(bar.lastTradeId)<=BigInt(tail.lastTradeId)).sort((a,b)=>BigInt(a.firstTradeId)<BigInt(b.firstTradeId)?-1:1).slice(-cap)
      for(let index=this.tickSamples.length-1;index>0;index--)if(BigInt(this.tickSamples[index-1]!.lastTradeId)+1n!==BigInt(this.tickSamples[index]!.firstTradeId)){this.tickSamples=this.tickSamples.slice(index);break}
      const classified=classifyFootprintBars(this.tickSamples)
      for(const bar of target){const value=bar as typeof head&{lastTradeId:string};this.footprints.set(footprintIdentity(bar),estimatedFootprint(bar,range(classified,BigInt(value.firstTradeId),BigInt(value.lastTradeId),sample=>BigInt(sample.firstTradeId),sample=>BigInt(sample.lastTradeId)),rowSize,this.settings,'1T'))}
      if(this.extended())for(const bar of target){const day=dayOf(bar.time),key=footprintIdentity(bar);if(this.sessions.get(day)?.anchor===key)continue
        if(target.find(value=>dayOf(value.time)===day)!==bar)continue
        const prefix=classified.filter(sample=>sample.sessionStart===day&&BigInt(sample.lastTradeId)<BigInt((bar as typeof head).firstTradeId))
        this.sessions.set(day,{anchor:key,delta:prefix.reduce((sum,row)=>sum+row.buyVolume-row.sellVolume,0),complete:this.tickSamples.length<cap})
      }
      used.add('1T')
    }else{
      let remaining=[...target]
      for(const base of this.bases()){
        if(!remaining.length)break
        let samples
        if(base===tf)samples=classifyFootprintBars(this.host!.bars() as ChartBar[])
        else try{samples=await this.loadSamples(base,this.extended()?dayOf(remaining[0]!.time):remaining[0]!.time,Math.min(clock,remaining[remaining.length-1]!.closeTime),signal)}catch(error){if([404,422].includes((error as {status?:number}).status??0))continue;throw error}
        if(signal.aborted)throw signal.reason
        const next:ChartBar[]=[]
        for(const bar of remaining){
          const selected=range(samples,bar.time,Math.min(bar.closeTime,replay?clock:Infinity),sample=>sample.time,sample=>replay?sample.closeTime:sample.time+1),footprint=estimatedFootprint(bar,selected,rowSize,this.settings,base)
          if(selected.length&&(footprint.complete||bar.closed===false||base===tf)){this.footprints.set(footprintIdentity(bar),footprint);used.add(base)}else next.push(bar)
        }
        remaining=next
      }
      for(const bar of remaining)this.footprints.delete(footprintIdentity(bar))
      if(this.extended()&&periodDuration(tf)<86400000){
        const days=new Set<number>()
        for(const bar of target){
          const day=dayOf(bar.time);if(days.has(day))continue;days.add(day)
          const base=this.footprints.get(footprintIdentity(bar))?.sourceTimeframe;if(!base)continue
          const samples=await this.loadSamples(base,day,bar.time,signal),entry=this.samples.get(base)!,prefix=range(samples,day,bar.time,row=>row.time,row=>row.time+1)
          this.sessions.set(day,{anchor:footprintIdentity(bar),delta:prefix.reduce((sum,row)=>sum+row.buyVolume-row.sellVolume,0),complete:entry.from<=day&&(this.info!.session!=='24x7'||bar.time===day||prefix[0]?.time===day)})
        }
      }
    }
    this.status.sources=[...used]
  }
  private extended(){return this.settings.summary==='table'&&this.settings.tableMetrics==='extended'}
  private cumulative(target:ChartBar[]){
    const tf=backendTimeframe(this.host!.timeframe),intraday=isTickTimeframe(tf)||periodDuration(tf)<86400000
    let day=-1,total=0,complete=false
    for(const bar of target){const footprint=this.footprints.get(footprintIdentity(bar));if(!footprint)continue
      if(!intraday){footprint.cvd=footprint.delta;footprint.sessionComplete=footprint.complete;continue}
      const current=dayOf(bar.time)
      if(current!==day){day=current;const prefix=this.sessions.get(day);total=prefix?.delta??0;complete=prefix?.complete??false}
      total+=footprint.delta;complete=complete&&footprint.complete;footprint.cvd=total;footprint.sessionComplete=complete
    }
  }
}
