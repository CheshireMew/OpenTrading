export const PINE_ADAPTER_VERSION:string
export function installPineRuntimeCompat():void
export function setPineReplayTime(time:number|undefined):void
export function setPinePrimaryBars(symbol:string,timeframe:string,bars:unknown[],style?:string):void
export function updatePinePrimaryBar(bar:{time:number}):void

export function setPineSymbolCatalog(catalog: import("./generatedContracts").ChartSymbol[]):void
