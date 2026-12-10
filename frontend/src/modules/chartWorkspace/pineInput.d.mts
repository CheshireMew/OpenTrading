import type {ChartBars, PineProgress, PineRunRequest} from './generatedContracts'
export const DEFAULT_INPUT_BUDGET: {bars:number;bytes:number}
export function inputBudget(value?:{bars:number;bytes:number}):{add(bars:unknown[],size?:number):void}
export function loadPineInput(request:PineRunRequest,api:string,progress?:(progress:PineProgress)=>void):Promise<Pick<ChartBars,'symbol'|'bars'>>
