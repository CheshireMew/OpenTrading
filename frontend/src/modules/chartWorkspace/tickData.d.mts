import type {ChartTickBar,ChartTickBars} from './generatedContracts'
export function validateTickBar(bar:unknown,timeframe:string):ChartTickBar
export type PineTickRange={from?:number;to?:number;limit?:number;beforeKey?:string;through?:string;since?:string;boundary?:'closed'|'asof'|'containing'}
export function loadPineTickBars(fetch:(query:{symbol:string;timeframe:'1T'|'10T'|'100T'|'1000T';limit:number;before?:string;end?:number;through?:string;boundary?:'closed'|'asof'|'containing'},signal?:AbortSignal)=>Promise<ChartTickBars>,symbol:string,timeframe:string,range?:PineTickRange,signal?:AbortSignal):Promise<ChartTickBar[]>
