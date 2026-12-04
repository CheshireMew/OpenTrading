import type {SeriesDataEngine,SeriesDataEngineHost} from '@luxalgo/vela/plugin'
import type {OHLCV,DataControl} from '@luxalgo/vela'
import {chartApi,type ChartBar,type ChartSymbol,type ReplayRange} from './api'
import {supportsTimeframe,backendTimeframe,isTickTimeframe,periodDuration,periodEnd} from './intervals.mjs'
import {volumeProfileRuntime} from './volumeProfile'
import type {OpenTradingProvider} from './provider'
import {tpoSettings,tpoRowTicks,tpoSourceTimeframe,tpoPeriodWindow,tpoLevels,tpoTouchBars,type TpoSettings,type TpoResult,type TpoProfile,type TpoLevel} from './tpo.mjs'
import TpoWorker from './tpo.worker?worker'

export type TpoHit={profile:string;block?:number;price:number}
export type TpoData={kind:'tpo';id:string;active:boolean;revision:number;settings:TpoSettings;profiles:TpoProfile[];levels:TpoLevel[];timezone:string;status:{loading:boolean;error?:string;partial:boolean;ticksPerRow:number;sourceTimeframe:string};onFrame:(bars:readonly OHLCV[],from:number,to:number)=>void;retry:()=>void;edit:(action:'split'|'merge'|'expand'|'reset',hit?:TpoHit)=>void;commit?:(settings:TpoSettings)=>void;resetEdits?:boolean;hit?:(x:number,y:number)=>TpoHit|undefined}
const grouping=(s:TpoSettings)=>JSON.stringify([s.periodCount,s.periodUnit,s.blockSize,s.session,s.sessionCount,...Array.from({length:5},(_,i)=>i+1).flatMap(i=>['StartHour','StartMinute','EndHour','EndMinute'].map(edge=>s[`session${i}${edge}`]))])
const stamp=(bar:ChartBar|undefined)=>bar?JSON.stringify([bar.time,bar.closeTime,bar.open,bar.high,bar.low,bar.close,bar.volume,bar.closed]):''
const channels=new WeakMap<DataControl,{source?:TpoData;listeners:Set<()=>void>}>()
export function tpoChannel(data:DataControl){let channel=channels.get(data);if(!channel){channel={listeners:new Set()};channels.set(data,channel)}return channel}
export class TpoEngine implements SeriesDataEngine{
  private host?:SeriesDataEngineHost
  private info?:ChartSymbol
  private options=tpoSettings()
  private active=false
  private stopped=false
  private generation=0
  private abort?:AbortController
  private timer?:ReturnType<typeof setTimeout>
  private worker?:Worker
  private rejectJob?: (reason:unknown)=>void
  private ticks?:number
  private refreshTicks=false
  private range?:{from:number;to:number}
  private samples=new Map<number,ChartBar>()
  private nonTrading:ReplayRange[]=[]
  private live=new Map<number,ChartBar>()
  private unsubscribe?:()=>void
  private runtime?:ReturnType<typeof volumeProfileRuntime>
  private viewport={from:0,to:Infinity}
  private desired=''
  private revision=0
  private dirty=false
  private retryAt=0
  private sourceTf=''
  private lastClock=0
  private profiles=new Map<string,TpoProfile>()
  readonly data:TpoData
  constructor(id='tpo'){
    this.data={kind:'tpo',id,active:false,revision:0,settings:this.options,profiles:[],levels:[],timezone:'Etc/UTC',status:{loading:false,partial:false,ticksPerRow:1,sourceTimeframe:''},onFrame:(_bars,from,to)=>this.frame(from,to),retry:()=>{this.retryAt=0;this.dirty=true;this.schedule()},edit:(action,hit)=>this.edit(action,hit)}
  }
  start(host:SeriesDataEngineHost){this.host=host;this.runtime=volumeProfileRuntime(host.data);this.runtime.actions.add(this.activity);this.active=true;this.frame(Math.max(0,host.bars().length-60),host.bars().length-1);this.publish();this.schedule()}
  suspend(){this.active=false;this.cancel();this.publish()}
  resume(){if(this.stopped)return;this.active=true;this.refreshTicks=this.options.rowSize==='auto';this.desired='';this.dirty=true;this.publish();this.schedule()}
  stop(){this.stopped=true;this.active=false;this.cancel();this.runtime?.actions.delete(this.activity);this.samples.clear();this.profiles.clear();this.data.profiles=[];this.data.levels=[];this.publish()}
  onViewport(){if(this.active)this.schedule()}
  onBars(){this.desired='';this.dirty=true;this.schedule()}
  onSettings(values:Record<string,unknown>){
    try{
      const daily=(values.periodUnit??'d')==='d'&&Number(values.periodCount??1)===1,adjusted=!daily&&values.session!=null&&values.session!=='all'
      const next=tpoSettings(daily?values:{...values,session:'all'}),reset=grouping(next)!==grouping(this.options),rowChanged=next.rowSize!==this.options.rowSize||next.ticksPerRow!==this.options.ticksPerRow
      const editsChanged=JSON.stringify([next.splits,next.merges])!==JSON.stringify([this.options.splits,this.options.merges]),mathChanged=reset||rowChanged||editsChanged||next.valueAreaPct!==this.options.valueAreaPct||next.ibBlocks!==this.options.ibBlocks
      if(this.host&&reset){next.splits=[];next.merges=[];this.data.resetEdits=true}
      if(adjusted)this.data.resetEdits=true
      this.options=next
      if(mathChanged){this.cancel();this.profiles.clear();this.data.profiles=[];this.data.levels=[];if(rowChanged)this.ticks=undefined;if(reset){this.samples.clear();this.range=undefined;this.nonTrading=[]}}
      this.retryAt=0;this.desired='';this.dirty=true;this.data.status.error=undefined;this.publish();this.schedule()
    }catch(error){this.data.status.error=error instanceof Error?error.message:String(error);this.publish()}
  }
  private activity=()=>{if(this.runtime?.paused)this.cancel();else if(this.active){this.desired='';this.dirty=true;this.schedule()}}
  private replay(){return /^replay\d*:/.test(this.host?.symbol??'')}
  private clock(){return this.replay()?this.runtime?.replayTime?.()??0:Date.now()-(this.info?.metadata?.data_status==='delayed'?900000:0)}
  private zone(){return this.options.session==='custom'?this.runtime?.timezone?.()??this.info?.timezone??'Etc/UTC':this.info?.timezone??'Etc/UTC'}
  private enabled(){return this.active&&!this.stopped&&!this.runtime?.paused}
  private bars(){const tf=backendTimeframe(this.host!.timeframe),clock=this.clock(),raw=this.runtime?.sourceBars?.();return (raw?.length?raw:this.host!.bars()).map(raw=>{const bar=raw as ChartBar,closeTime=Number.isFinite(bar.closeTime)&&bar.closeTime>bar.time?bar.closeTime:periodEnd(bar.time,tf,0,bar.sessionStart,bar.sessionEnd);return {...bar,closeTime,closed:bar.closed??closeTime<=clock}})}
  private publish(){this.data.active=this.active;this.data.settings=this.options;this.data.revision=++this.revision;this.host?.pushData(this.data);if(this.host&&this.data.id==='tpo'){const channel=tpoChannel(this.host.data);channel.source=this.data;for(const listener of channel.listeners)listener()}}
  private cancel(){this.generation++;this.abort?.abort();this.abort=undefined;clearTimeout(this.timer);this.timer=undefined;this.unsubscribe?.();this.unsubscribe=undefined;this.worker?.terminate();this.worker=undefined;this.rejectJob?.(new DOMException('Aborted','AbortError'));this.rejectJob=undefined;this.data.status.loading=false}
  private frame(from:number,to:number){
    if(!this.host||!this.active)return
    this.viewport={from,to}
    const clock=this.clock(),backwards=this.replay()&&clock<this.lastClock;this.lastClock=clock
    if(backwards){this.cancel();this.profiles.clear();this.data.profiles=[];this.data.levels=[];this.desired='';this.publish()}
    const bars=this.host.bars() as readonly ChartBar[],first=bars[Math.max(0,Math.floor(from)-1)],last=bars[Math.min(bars.length-1,Math.ceil(to)+1)]
    const key=JSON.stringify([first?.time,stamp(last),this.zone(),Math.floor(this.clock()/60000)])
    if(key!==this.desired){this.desired=key;this.dirty=true;this.schedule()}
  }
  private schedule(){if(!this.enabled()||this.timer||this.abort||Date.now()<this.retryAt)return;this.timer=setTimeout(()=>{this.timer=undefined;void this.load()},100)}
  private async calculate(bars:ChartBar[],cutoff:number,signal:AbortSignal):Promise<TpoResult>{
    this.worker??=new TpoWorker()
    const id=this.generation,worker=this.worker
    return new Promise((resolve,reject)=>{
      this.rejectJob=reject
      worker.onerror=event=>{this.rejectJob=undefined;reject(Error(event.message))}
      worker.onmessage=({data})=>{if(data.id!==id||signal.aborted)return;this.rejectJob=undefined;if(data.error)reject(Error(data.error));else resolve(data.result)}
      worker.postMessage({id,bars,info:JSON.parse(JSON.stringify(this.info)),settings:JSON.parse(JSON.stringify(this.options)),runtime:{cutoff,timezone:this.zone(),ticksPerRow:this.ticks,nonTrading:this.nonTrading,replay:this.replay()}})
    })
  }
  private async follow(){
    if(this.unsubscribe||!this.host?.live||this.replay()||!this.enabled())return
    const provider=this.host.data.providerInstance('opentrading') as OpenTradingProvider|undefined
    if(provider)this.unsubscribe=provider.subscribe(this.info!.id,this.sourceTf,raw=>{if(!this.enabled())return;const value=raw as ChartBar,closeTime=value.closeTime??periodEnd(value.time,this.sourceTf,0,value.sessionStart,value.sessionEnd),bar={...value,closeTime,closed:value.closed??closeTime<=this.clock()};this.live.set(bar.time,bar);this.samples.set(bar.time,bar);while(this.live.size>1000)this.live.delete(this.live.keys().next().value!);this.dirty=true;this.schedule()})
  }
  private async fetchRange(from:number,to:number,signal:AbortSignal){
    let cursor=from;const step=periodDuration(this.sourceTf),clock=this.clock(),proof:ReplayRange[]=[]
    while(cursor<Math.min(to,clock)){
      const end=Math.min(to,clock,cursor+1000*step),page=await chartApi.replayBars({symbol:this.info!.id,timeframe:this.sourceTf,start:cursor,end,limit:1000},signal)
      if(signal.aborted)throw signal.reason
      if(page.symbol.id!==this.info!.id||backendTimeframe(page.timeframe)!==this.sourceTf)throw Error('tpoInvalidSource')
      proof.push(...(page.replay_coverage?.non_trading_ranges??[]))
      for(const bar of page.bars)if(bar.time>=cursor&&bar.time<end&&bar.closeTime<=clock)this.samples.set(bar.time,this.live.get(bar.time)??bar)
      const last=page.bars[page.bars.length-1],next=last?Math.max(last.closeTime,page.replay_coverage?.next_start??0):page.replay_coverage?.next_start??end
      if(next<=cursor)throw Error('tpoSourceGap');cursor=next
    }
    this.nonTrading=[...this.nonTrading,...proof].sort((a,b)=>a.start-b.start)
    if(!this.replay()&&to>=clock){
      const page=await chartApi.bars({symbol:this.info!.id,timeframe:this.sourceTf,start:Math.max(from,clock-2*step),end:clock,limit:5},signal)
      if(page.symbol.id!==this.info!.id||backendTimeframe(page.timeframe)!==this.sourceTf)throw Error('tpoInvalidSource')
      for(const bar of page.bars)if(bar.time>=from&&bar.time<to)this.samples.set(bar.time,this.live.get(bar.time)??bar)
    }
  }
  private async load(){
    if(!this.enabled()||!this.host||this.abort)return
    const generation=++this.generation,abort=this.abort=new AbortController();this.dirty=false;this.data.status.loading=true;this.data.status.error=undefined;this.publish()
    try{
      const provider=this.host.data.providerInstance('opentrading') as OpenTradingProvider|undefined
      if(!this.info){if(!provider)throw Error('tpoUnavailable');this.info=await provider.resolve(this.host.symbol)}
      if(isTickTimeframe(backendTimeframe(this.host.timeframe)))throw Error('tpoTickUnavailable')
      const sourceTf=tpoSourceTimeframe(this.info,this.options)
      if(!supportsTimeframe(this.info,sourceTf))throw Error('tpoBlockUnavailable')
      if(sourceTf!==this.sourceTf){this.unsubscribe?.();this.unsubscribe=undefined;this.sourceTf=sourceTf;this.samples.clear();this.range=undefined;this.nonTrading=[];this.live.clear()}
      const bars=this.bars(),view=this.host.bars() as readonly ChartBar[],first=view[Math.max(0,Math.floor(this.viewport.from)-1)],last=view[Math.min(view.length-1,Math.ceil(this.viewport.to)+1)]
      if(!first||!last)return
      const zone=this.zone(),clock=this.clock(),step=periodDuration(sourceTf)
      if(zone!==this.data.timezone&&this.data.profiles.length){this.options={...this.options,splits:[],merges:[]};this.data.resetEdits=true;this.profiles.clear()}
      this.data.timezone=zone
      const lastClose=Number.isFinite(last.closeTime)&&last.closeTime>last.time?last.closeTime:periodEnd(last.time,backendTimeframe(this.host.timeframe),0,last.sessionStart,last.sessionEnd)
      const a=tpoPeriodWindow(first.time,this.options,zone),b=tpoPeriodWindow(lastClose-1,this.options,zone),before=tpoPeriodWindow(a.from-1,this.options,zone)
      const to=this.replay()?Math.min(clock,b.to):Math.min(Math.ceil(clock/step)*step,b.to),from=Math.max(before.from,to-200000*step)
      if(to<=from)return
      if(this.ticks===undefined||this.refreshTicks){let end=bars.length;while(end>0&&bars[end-1]!.time>last.time)end--;const selected=bars.slice(Math.max(0,end-300),end);const ticks=tpoRowTicks(selected,Number(this.info.metadata?.mintick),this.options);if(this.ticks!==undefined&&this.ticks!==ticks)this.profiles.clear();this.ticks=ticks;this.refreshTicks=false}
      if(!this.range){await this.fetchRange(from,to,abort.signal);this.range={from,to}}
      else{
        if(from<this.range.from)await this.fetchRange(from,this.range.from,abort.signal)
        if(to>this.range.to)await this.fetchRange(Math.max(from,this.range.to-step),to,abort.signal)
        this.range={from:Math.min(from,this.range.from),to:Math.max(to,this.range.to)}
      }
      if(abort.signal.aborted)throw abort.signal.reason
      await this.follow()
      const samples=[...this.samples.values()].filter(bar=>bar.time>=from&&bar.time<to).sort((a,b)=>a.time-b.time)
      if(!samples.length)throw Error(['pre','post'].includes(this.options.session)?'tpoSessionUnavailable':'tpoNeedsHistory')
      const result=await this.calculate(samples,clock,abort.signal)
      if(abort.signal.aborted||!this.enabled()||this.generation!==generation)return
      if(!result.profiles.length)throw Error(['pre','post'].includes(this.options.session)?'tpoSessionUnavailable':'tpoNoSessionData')
      for(const profile of result.profiles){for(const [key,existing] of this.profiles)if(existing.from===profile.from&&key!==profile.id)this.profiles.delete(key);this.profiles.set(profile.id,profile)}
      const profiles=[...this.profiles.values()].sort((a,b)=>a.from-b.from)
      while(profiles.length>500||profiles.reduce((sum,profile)=>sum+profile.cells,0)>1000000){const index=profiles.findIndex(profile=>profile.to<from);if(index<0)break;this.profiles.delete(profiles[index]!.id);profiles.splice(index,1)}
      const previousLevels=new Map(this.data.levels.map(level=>[level.id,level])),touches=tpoTouchBars([...this.samples.values()],bars,{cutoff:clock,replay:this.replay()})
      this.data.profiles=profiles;this.data.levels=tpoLevels(profiles,touches,this.options).map(level=>{const previous=previousLevels.get(level.id);return this.options['extend'+level.kind]==='untilTouch'&&previous?.touchedAt!=null&&level.touchedAt==null?{...level,to:previous.to,touchedAt:previous.touchedAt}:level});this.data.status={loading:false,partial:result.profiles.some(profile=>!profile.coverageComplete),ticksPerRow:result.ticksPerRow,sourceTimeframe:sourceTf}
      if(['pre','post'].includes(this.options.session)&&!profiles.length)throw Error('tpoSessionUnavailable')
      if(this.samples.size>200000){for(const time of [...this.samples.keys()])if(time<from||time>=to)this.samples.delete(time);this.range={from,to}}
      this.nonTrading=this.nonTrading.filter(range=>range.end>=from&&range.start<=to)
    }catch(error){if(!abort.signal.aborted&&generation===this.generation){this.data.status.error=error instanceof Error?error.message:String(error);this.retryAt=Date.now()+5000}}
    finally{if(this.abort===abort)this.abort=undefined;if(generation===this.generation){this.data.status.loading=false;this.publish();if(this.dirty)this.schedule()}}
  }
  private edit(action:'split'|'merge'|'expand'|'reset',hit?:TpoHit){
    const next={...this.options},profile=this.data.profiles.find(profile=>profile.id===hit?.profile)
    if(action==='reset'){next.splits=[];next.merges=[]}
    else if(action==='expand')next.expanded=!next.expanded
    else if(action==='split'&&profile&&hit?.block&&hit.block>0){const time=profile.blocks[hit.block]?.time;if(time==null)return;next.splits=[...new Set([...next.splits,time])];next.merges=next.merges.filter(value=>value!==time)}
    else if(action==='merge'&&profile&&this.data.profiles.findIndex(value=>value.id===profile.id)>0){next.merges=[...new Set([...next.merges,profile.from])];next.splits=next.splits.filter(value=>value!==profile.from)}else return
    this.onSettings(next);this.data.commit?.(next)
  }
}
