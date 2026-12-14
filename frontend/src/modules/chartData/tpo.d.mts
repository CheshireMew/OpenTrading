import type {ChartBar,ChartSymbol,ReplayRange} from '../chartWorkspace/generatedContracts'
export type TpoSettings={
  [key:string]:unknown;periodCount:number;periodUnit:'d'|'w'|'M';blockSize:string;rowSize:'auto'|'manual';ticksPerRow:number;valueAreaPct:number;session:'all'|'each'|'regular'|'pre'|'post'|'custom';sessionCount:number;ibBlocks:number;letters:boolean;blocks:boolean;expanded:boolean;outsideOpacity:number;summary:boolean;showPoc:boolean;showVah:boolean;showVal:boolean;showPoorHigh:boolean;showPoorLow:boolean;showSinglePrints:boolean;showMidpoint:boolean;showOpen:boolean;showClose:boolean;showIb:boolean;extendPoc:'none'|'untilTouch'|'forever';extendVah:'none'|'untilTouch'|'forever';extendVal:'none'|'untilTouch'|'forever';extendPoorHigh:'none'|'untilTouch'|'forever';extendPoorLow:'none'|'untilTouch'|'forever';extendSinglePrints:'none'|'untilTouch'|'forever';showVolume:boolean;volumeValues:boolean;volumePoc:boolean;volumeVah:boolean;volumeVal:boolean;volumePlacement:'left'|'right';volumeColor:string;volumeVaColor:string;colorA:string;colorZ:string;colorLowerA:string;colorLowerZ:string;lineColor:string;lineWidth:number;lineSource:string;fontSize:number;splits:number[];merges:number[]
}
export type TpoBlock={time:number;closeTime:number;open:number;high:number;low:number;close:number;volume:number;index:number;letter:string}
export type TpoRow={price:number;upper:number;blocks:number[];volume:number}
export type TpoProfile={id:string;from:number;to:number;windows:{from:number;to:number}[];blocks:TpoBlock[];rows:TpoRow[];rowSize:number;low:number;high:number;open:number;close:number;poc:number;vaLow:number;vaHigh:number;totalTpo:number;totalVolume:number;maxCount:number;volumePoc:number;volumeVaLow:number;volumeVaHigh:number;maxVolume:number;ibHigh:number;ibLow:number;ibComplete:boolean;rotation:number;abovePoc:number;belowPoc:number;singlePrints:{low:number;high:number;price:number;firstBlock:number}[];poorHigh:boolean;poorLow:boolean;coverageComplete:boolean;complete:boolean;cells:number}
export type TpoLevel={id:string;profile:string;kind:string;price:number;upper?:number;from:number;to:number;touchedAt?:number}
export type TpoResult={profiles:TpoProfile[];ticksPerRow:number;rowSize:number;timezone:string}
export const TPO_BLOCKS:string[]
export const TPO_DEFAULTS:Readonly<TpoSettings>
export function tpoSettings(value?:Partial<TpoSettings>|Record<string,unknown>):TpoSettings
export function tpoZonedTime(local:number,zone:string):number
export function tpoPeriodWindow(time:number,settings?:Partial<TpoSettings>,zone?:string):{from:number;to:number}
export function tpoRowTicks(bars:readonly ChartBar[],mintick:number,settings?:Partial<TpoSettings>):number
export function tpoSourceTimeframe(info:ChartSymbol,settings?:Partial<TpoSettings>):string
export function tpoWindowForBar(bar:ChartBar,options:TpoSettings,zone?:string):{from:number;to:number}|undefined
export function tpoValueArea(counts:number[],percent:number,poc?:number):{poc:number;low:number;high:number;total:number}
export function tpoLetter(index:number):string
export function buildTpoProfiles(bars:ChartBar[],info:ChartSymbol,settings?:Partial<TpoSettings>,runtime?:{cutoff?:number;timezone?:string;ticksPerRow?:number;nonTrading?:ReplayRange[];replay?:boolean}):TpoResult
export function tpoLevels(profiles:TpoProfile[],bars:ChartBar[],settings?:Partial<TpoSettings>):TpoLevel[]
export function tpoTouchBars(source:ChartBar[],chart:ChartBar[],options?:{cutoff?:number;replay?:boolean}):ChartBar[]
