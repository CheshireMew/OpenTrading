import type {ChartBar,NativeFootprint} from '../chartWorkspace/generatedContracts'
export type FootprintOptions={calculation?:'aggregated'|'ticks';rowSize?:'auto'|'manual';ticksPerRow?:number;atrLength?:number;display?:'cluster'|'profile';type?:'buySell'|'delta'|'total'|'ladder';gradient?:boolean;showPoc?:boolean;showValueArea?:boolean;valueAreaPct?:number;imbalancePct?:number;showImbalances?:boolean;stackedLevels?:number;showStacked?:boolean;summary?:'box'|'table'|'none';tableMetrics?:'basic'|'extended';maxTicks?:number;buyColor?:string;sellColor?:string;pocColor?:string;textColor?:string;fontSize?:number}
export type FootprintRow={price:number;upper:number;buyVolume:number;sellVolume:number;tradeCount:number;total:number;delta:number;buyImbalance:boolean;sellImbalance:boolean}
export type Footprint=Omit<NativeFootprint,'rows'|'key'>&{key:string;rows:FootprintRow[];source?:string;sourceTimeframe?:string;total:number;buyVolume:number;sellVolume:number;delta:number;maxVolume:number;poc:number;vaLow:number;vaHigh:number;stacked:{side:'buy'|'sell';low:number;high:number;levels:number}[];cvd?:number;sessionComplete?:boolean}
export const FOOTPRINT_DEFAULTS:Readonly<Required<FootprintOptions>>
export function footprintIdentity(bar:{key?:string;time:number}):string
export function footprintSettings(value?:FootprintOptions):Required<FootprintOptions>
export function footprintRowTicks(bars:readonly ChartBar[],mintick:number,settings?:FootprintOptions):number
export function classifyFootprintBars<T extends ChartBar>(bars:readonly T[]):(T&{buyVolume:number;sellVolume:number})[]
export function finishFootprint(raw:NativeFootprint|Record<string,unknown>,bar:ChartBar,settings?:FootprintOptions):Footprint
export function estimatedFootprint(bar:ChartBar,samples:(ChartBar&{buyVolume:number;sellVolume:number})[],rowSize:number,settings?:FootprintOptions,sourceTimeframe?:string):Footprint
export function mergeNativeFootprint(previous:NativeFootprint|undefined,next:NativeFootprint):NativeFootprint
export function validateNativeFootprint(value:unknown):NativeFootprint
export function footprintZones(bars:readonly ChartBar[],footprints:Map<string,Footprint>):{side:'buy'|'sell';low:number;high:number;levels:number;from:number;to:number}[]
