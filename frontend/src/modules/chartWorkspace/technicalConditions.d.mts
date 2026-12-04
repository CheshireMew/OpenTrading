import type {ChartSeriesSettings} from './chartSeriesContext.mjs'
import type {TechnicalTpo,TpoCheckpoint} from './tpoAlerts.mjs'
export type FootprintAlertMetric='footprint_delta'|'footprint_buy_volume'|'footprint_sell_volume'|'footprint_total_volume'|'footprint_buy_imbalance'|'footprint_sell_imbalance'|'footprint_stacked_buy'|'footprint_stacked_sell'
export type TechnicalCondition={left:'close'|'rsi'|'sma'|'ema'|'volume'|FootprintAlertMetric;period?:number;basis?:'open'|'high'|'low'|'close'|'hl2'|'hlc3'|'ohlc4';operator:'gt'|'gte'|'lt'|'lte'|'crosses'|'crosses_above'|'crosses_below'|'between'|'outside'|'enters'|'exits'|'moves_up'|'moves_down'|'moves_up_percent'|'moves_down_percent';lookback?:number;right:'number'|'close'|'rsi'|'sma'|'ema'|'trendline';right_period?:number;value?:number;second?:number;time1?:number;time2?:number;price1?:number;price2?:number;bar_key1?:string;bar_key2?:string;bar_offset1?:number;bar_offset2?:number}
export type TechnicalFootprint={calculation:'aggregated'|'ticks';ticksPerRow:number;valueAreaPct?:number;imbalancePct?:number;stackedLevels?:number;maxTicks?:number}
export type TechnicalSpec={version:1;kind:'conditions'|'pine'|'strategy'|'footprint'|'tpo';timeframe:string;chart?:ChartSeriesSettings;footprint?:TechnicalFootprint;tpo?:TechnicalTpo;combine?:'all'|'any';conditions?:TechnicalCondition[];source?:string;libraries?:Record<string,string>;inputs?:Record<string,any>;props?:Record<string,any>;title?:string;strategy_events?:'fills'|'alerts'|'both';initial_bars?:number;seed_start?:number;initial_through?:number;engine?:string;symbols?:string[];seeds?:Record<string,{start:number;through:number;checkpoint?:TpoCheckpoint}>;watchlist_name?:string}
export const technicalMetrics:string[]
export const technicalOperators:string[]
export const footprintAlertMetrics:FootprintAlertMetric[]
export const footprintAlertOperators:string[]
export function normalizeTechnicalSpec(value:unknown):TechnicalSpec
export function technicalHistoryBars(value:TechnicalSpec):number
export function technicalMinimumBars(value:TechnicalSpec):number
export function technicalPineSource(value:TechnicalSpec,bars?:import('./api').ChartBar[]):string
export function technicalAlertEvents(result:Record<string,any>,bars:Record<string,any>[],spec:TechnicalSpec,after:number):{id:string;time:number;bar_time:number;type:string;title:string;message:string;price?:number;quantity?:number;direction?:number}[]
