import type {ChartBar} from '../chartWorkspace/generatedContracts'
export type PriceChartType='renko'|'range'|'linebreak'|'kagi'|'pnf'
export type PriceChartOptions={type?:PriceChartType;method?:'traditional'|'atr'|'percentage';source?:'close'|'ohlc';boxSize?:number;tickSize?:number;atrLength?:number;percentage?:number;rangeTicks?:number;reversal?:number;lines?:number;phantom?:boolean;maxBars?:number;timeframe?:string;nonTradingRanges?:{start:number;end:number}[]}
export type PriceChartBar=ChartBar&{key:string;sourceTime:number;sourceEnd:number;ordinal:number;boxSize:number;projection:boolean;estimatedVolume:true;phantom?:boolean;gapBridge?:boolean;boxes?:number;yang?:boolean;segments?:{from:number;to:number;yang:boolean}[]}
export type PriceChartResult={type:PriceChartType;bars:PriceChartBar[];boxSize:number;sourceCount:number;pendingVolume:number;estimatedVolume:true;estimatedPath:boolean;repaints:boolean}
export const priceChartTypes:PriceChartType[]
export function priceChartSettings(value?:PriceChartOptions):Required<Omit<PriceChartOptions,'timeframe'|'nonTradingRanges'>>&Pick<PriceChartOptions,'timeframe'|'nonTradingRanges'>
export function priceChartBox(input:Partial<ChartBar>[],options:PriceChartOptions):number
export function buildPriceChart(input:(Omit<ChartBar,'closeTime'|'closed'>&Partial<Pick<ChartBar,'closeTime'|'closed'>>)[],options:PriceChartOptions):PriceChartResult
export class PriceChartSeries{
  constructor(options:PriceChartOptions)
  settings:ReturnType<typeof priceChartSettings>
  raw:ChartBar[]
  value:PriceChartResult
  error?:string
  replace(input:ChartBar[]):PriceChartResult
  configure(options:PriceChartOptions):PriceChartResult
  update(bar:ChartBar):PriceChartResult
}
