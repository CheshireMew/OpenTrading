import { historyApi } from './history'
import { BASE } from '@/api/workspaceRequest'
import type {ChartSymbol,ChartBar} from '../chartWorkspace/generatedContracts'
import {normalizeTechnicalSpec,technicalHistoryBars,technicalMinimumBars,type TechnicalSpec} from './technicalSpec.mjs'
import type {technicalAlertEvents} from '../chartWorkspace/technicalConditions.mjs'
import {validatePineHistoryPage} from './pineHistory.mjs'
import {runPineTask} from './pineWorkerTask'
import {periodEnd,hasTradingSessions} from './intervals.mjs'
import {validateTpoCheckpoint,type TpoCheckpoint} from './tpoAlerts.mjs'

export type TechnicalResult={spec:TechnicalSpec;symbol:ChartSymbol;through:number;barCount:number;sourceBarCount?:number;alerts:ReturnType<typeof technicalAlertEvents>;warnings:string[];checkpoint?:TpoCheckpoint}

async function history(symbol:string,spec:TechnicalSpec,end:number,signal?:AbortSignal,after?:number){
  let start=spec.seed_start,info:ChartSymbol|undefined
  // Same finite-window rule as ChartTechnicalAlerts.history. Preserve the
  // original seed for recursive indicators, scripts and chart transforms.
  const resume=spec.kind==='conditions'&&!spec.chart&&after!=null&&start!=null&&after>start&&
    (spec.conditions??[]).every(c=>!['ema','rsi'].includes(c.left)&&!['ema','rsi','trendline'].includes(c.right))
  if(spec.kind==='tpo'&&after!=null){
    const previous=await historyApi.replayBars({symbol,timeframe:spec.timeframe,end:after,limit:1},signal)
    const bar=previous.bars[previous.bars.length-1];if(!bar?.closed||bar.closeTime>after)throw Error('TPO 警报的衔接行情不可用')
    start=bar.time
  }
  if(start==null||resume){
    let past:ChartBar[]=[],before=resume?after!:end
    const minimum=technicalMinimumBars(spec),needed=resume?minimum:technicalHistoryBars(spec)
    while(past.length<needed){
      const data=await historyApi.replayBars({symbol,timeframe:spec.timeframe,end:before,limit:Math.min(1000,needed-past.length)},signal)
      info=data.symbol;const batch=data.bars.filter(bar=>bar.closed&&bar.closeTime<=before)
      if(!batch.length)break
      if(!resume&&!past.length&&info.metadata?.data_status==='delayed')end=Math.min(end,batch[batch.length-1]!.closeTime)
      if(past.length&&batch[batch.length-1]!.time>=past[0]!.time)throw new Error('Market history pagination did not advance')
      past=[...batch,...past];before=batch[0]!.time
    }
    if(resume&&past[past.length-1]?.closeTime!==after)throw new Error('技术警报的衔接行情不可用')
    if(past.length<minimum)throw new Error('Not enough closed candles to evaluate the technical alert')
    start=Math.max(start??0,past[0]!.time)
  }
  const bars:ChartBar[]=[];let cursor=start
  const encoder=new TextEncoder()
  let bytes=encoder.encode(JSON.stringify(spec)).length
  while(cursor<end){
    const data=await historyApi.replayBars({symbol,timeframe:spec.timeframe,start:cursor,end,limit:1000},signal)
    info=data.symbol
    const {bars:batch,nextStart}=validatePineHistoryPage(data,{start:cursor,end,previous:bars[bars.length-1],requireOhlc:['strategy','footprint','tpo'].includes(spec.kind)||!!spec.chart&&(spec.chart.type==='heikinashi'||'method' in spec.chart&&spec.chart.method==='atr'||'source' in spec.chart&&spec.chart.source==='ohlc')})
    if(!batch.length){if(nextStart!=null&&nextStart>cursor&&nextStart<end){cursor=nextStart;continue}break}
    bytes+=encoder.encode(JSON.stringify(batch)).length
    if(bars.length+batch.length>250_000||bytes>64*1024**2)throw Error('技术警报历史超过计算上限，请缩短计算区间或重新保存规则')
    bars.push(...batch);cursor=batch[batch.length-1]!.closeTime
  }
  if(!info||bars.length<2)throw new Error('At least two closed candles are required')
  if(!hasTradingSessions(info)&&!['alpha','web3'].includes(info.market)&&(bars[0]!.time>=periodEnd(start,spec.timeframe)||periodEnd(bars[bars.length-1]!.closeTime,spec.timeframe)<=end))throw new Error('The requested history is incomplete')
  if((spec.kind==='footprint'||(spec.conditions??[]).some(c=>c.left==='volume'))&&info.metadata?.has_volume===false)throw new Error('The symbol has no trade volume')
  return {bars,info}
}

export async function computeBrowserTechnical(symbol:string,value:TechnicalSpec,options:{signal?:AbortSignal;after?:number;end?:number;adopt?:boolean;checkpoint?:TpoCheckpoint}={}):Promise<TechnicalResult>{
  const spec=normalizeTechnicalSpec(value),end=options.end??Date.now(),checkpoint=options.adopt?undefined:options.checkpoint
  if(checkpoint)validateTpoCheckpoint(checkpoint,{symbol,through:options.after})
  const deadline=AbortSignal.timeout(90_000)
  const signal=options.signal?AbortSignal.any([options.signal,deadline]):deadline
  const resume=!options.adopt&&(checkpoint||spec.kind!=='tpo')
  const {bars,info}=await history(symbol,spec,end,signal,resume?options.after:undefined)
  const after=options.after??Number.MAX_SAFE_INTEGER
  const task=runPineTask<Record<string,any>>({technicalSpec:spec,symbol:info,bars,after,checkpoint,api:location.origin+BASE,runId:crypto.randomUUID()},{signal})
  const result=await task.result,engine=result.engine+'/'+result.adapter
  if(spec.kind==='strategy'&&result.metadata.kind!=='strategy')throw new Error('Strategy fill alerts require strategy()')
  if(spec.engine&&spec.engine!==engine&&!options.adopt)throw new Error('The technical alert engine changed; save the rule again')
  return {spec:{...spec,seed_start:result.seed_start,initial_through:options.adopt?bars[bars.length-1]!.closeTime:spec.initial_through,engine},symbol:info,through:result.through,barCount:result.barCount,sourceBarCount:result.sourceBarCount,alerts:result.alerts,warnings:(result.warnings??[]).map((warning:any)=>String(warning.message)),...(result.checkpoint?{checkpoint:validateTpoCheckpoint(result.checkpoint,{symbol,through:result.through})}:{})}
}
