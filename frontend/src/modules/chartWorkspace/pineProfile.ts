import type {ChartBar,ChartSymbol} from './api'
import {runPineTask} from './pineWorkerTask'
import type {ChartSeriesSettings} from './chartSeriesContext.mjs'

export type PineProfile={version:1;method:string;clock:string;inclusive:boolean;elapsed_ms:number;execution_ms:number;bars:number;evaluations:number;first_bar:number;last_bar:number;functions:{name:string;calls:number;total_ms:number;average_ms:number}[]}
export type PineProfileContext={symbol:ChartSymbol;timeframe:string;bars:ChartBar[];rawBars?:ChartBar[];chart?:ChartSeriesSettings;clock?:number;chartStyle?:string}

export function profilePine(source:string,libraries:Record<string,string>,context:PineProfileContext,onProgress:(completed:number,total:number)=>void){
  const first=context.bars[0]!,last=context.bars[context.bars.length-1]!
  const task=runPineTask<{profile:PineProfile}>({source,libraries,profileOnly:true,symbol:context.symbol,bars:context.bars,rawBars:context.rawBars,chart:context.chart,clock:context.clock,chartStyle:context.chartStyle,api:location.origin+'/api/v1/chart-workspace',runId:crypto.randomUUID(),
    request:{symbol:context.symbol.id,timeframe:context.timeframe,start:first.time,end:Math.min(last.closeTime,context.clock??Date.now()),inputs:{},props:{}}},{progress:onProgress})
  return {result:task.result.then(result=>result.profile),cancel:task.cancel}
}
