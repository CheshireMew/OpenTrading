import type {ChartBar,ChartSymbol} from './generatedContracts'
import type {Footprint,FootprintOptions} from './footprint.mjs'
export function footprintSourceBar(bar:ChartBar):ChartBar
export function footprintSourceTimeframes(info:Pick<ChartSymbol,'timeframes'>,timeframe:string):string[]
export type FootprintSource={timeframe:string;bars:ChartBar[];unavailable?:boolean}
export function loadFootprintSources(info:ChartSymbol,timeframe:string,parents:ChartBar[],read:(tf:string,range:Record<string,unknown>)=>Promise<ChartBar[]>,options?:{cutoff?:number;maxBars?:number}):Promise<FootprintSource[]>
export function prepareFootprintSources(sources:FootprintSource[]):(FootprintSource&{bars:(ChartBar&{buyVolume:number;sellVolume:number})[]})[]
export function footprintHttpReader(api:string,info:ChartSymbol,options?:{signal?:AbortSignal;fetcher?:typeof fetch}):(tf:string,range:Record<string,unknown>)=>Promise<ChartBar[]>
export function sourceFootprint(parent:ChartBar,sources:ReturnType<typeof prepareFootprintSources>,rowSize:number,settings?:FootprintOptions,cutoff?:number,options?:{confirmedOnly?:boolean}):Footprint|undefined
