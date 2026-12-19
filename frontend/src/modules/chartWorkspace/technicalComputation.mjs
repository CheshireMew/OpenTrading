import {runPineComputation} from './pineComputation.mjs'
import {normalizeTechnicalSpec,technicalPineSource,technicalAlertEvents} from './technicalConditions.mjs'
import {chartSeriesBars} from './chartSeriesContext.mjs'
import {PINE_ENGINE_VERSION} from './pineCompatibility.mjs'
import {PINE_ADAPTER_VERSION} from './pineRuntimeCompat.mjs'
import {computeFootprintAlerts} from './footprintAlerts.mjs'
import {computeTpoAlerts} from './tpoAlerts.mjs'
import {isMomentumStudy} from './momentumMinutes.mjs'
import {momentumAlertBars} from './momentumAlerts.mjs'

/** Identical alert calculation in the browser worker and the owned Node worker. */
export async function runTechnicalComputation(payload,options){
  const spec=normalizeTechnicalSpec(payload.technicalSpec??payload.spec),raw=payload.bars
  if(spec.kind==='tpo')return computeTpoAlerts(payload,spec,payload.after??Number.MAX_SAFE_INTEGER)
  if(spec.kind==='footprint')return {...await computeFootprintAlerts(payload,spec,payload.after??Number.MAX_SAFE_INTEGER),engine:PINE_ENGINE_VERSION,adapter:PINE_ADAPTER_VERSION}
  const after=payload.after??Number.MAX_SAFE_INTEGER
  const momentum=spec.kind==='pine'&&isMomentumStudy(spec.source)&&!spec.chart
  const bars=momentum?await momentumAlertBars(payload,raw,after,spec.timeframe,options?.minuteCache):chartSeriesBars(raw,spec.chart,payload.symbol,spec.timeframe)
  const result=await runPineComputation({...payload,bars,rawBars:raw,chart:spec.chart,chartStyle:spec.chart?.type,prepareOnly:bars.length===0,
    source:technicalPineSource(spec,bars),libraries:spec.libraries??{},alertOnly:true,alertAfter:after,
    request:{symbol:payload.symbol.id,timeframe:spec.timeframe,start:momentum?bars[0].time:raw[0].time,end:raw.at(-1).closeTime,inputs:spec.inputs??{},props:spec.props??{}}},options)
  if(spec.kind==='strategy'&&result.metadata.kind!=='strategy')throw Error('Strategy fill alerts require strategy()')
  const warnings=[...result.warnings??[]]
  if(spec.chart)warnings.push({message:spec.kind==='strategy'?'策略提醒按保存的合成图形计算，模拟成交价不代表市场真实成交价。':'提醒按保存的图表类型与参数计算，合成价格和成交量由源 K 线估算。'})
  if(!bars.length)warnings.push({message:'所选参数尚未生成合成图形，提醒将继续监控新行情。'})
  const alerts=technicalAlertEvents(result,bars,spec,momentum?Math.max(after,raw[0].time):after)
  if(momentum)for(const alert of alerts)alert.message=alert.message.replaceAll('{{ticker}}',payload.symbol.symbol)
  // Momentum rebuilds from the rolling minute seed. The last two primary
  // candles suffice for the next handoff, including a no-change evaluation.
  return {alerts,through:raw.at(-1).closeTime,seed_start:momentum?raw.at(-2).time:raw[0].time,
    engine:result.engine??PINE_ENGINE_VERSION,adapter:result.adapter??PINE_ADAPTER_VERSION,metadata:result.metadata,warnings,barCount:momentum?raw.length:bars.length,sourceBarCount:raw.length}
}
