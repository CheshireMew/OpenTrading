import type {ChartBar,ChartSymbol} from '../chartWorkspace/generatedContracts'
import type {PriceChartOptions,PriceChartType} from './priceCharts.mjs'
export type ChartSeriesSettings={type:'heikinashi'}|Omit<PriceChartOptions,'type'|'tickSize'|'maxBars'|'timeframe'|'nonTradingRanges'>&{type:PriceChartType}
export const syntheticChartTypes:string[]
export function normalizeChartSeries(value:unknown):ChartSeriesSettings|undefined
export function chartSeriesForStyle(style:unknown,settings?:Record<string,unknown>):ChartSeriesSettings|undefined
export function chartSeriesBars(raw:ChartBar[],value:ChartSeriesSettings|undefined,info:ChartSymbol,timeframe:string):ChartBar[]
export function chartPointLogical(bars:(Pick<ChartBar,'time'>&{key?:string})[],point:{time:number;barKey?:string;barOffset?:number}):number
