import type {ScriptingEngine,ExecutionRequest,ExecutionHandlers,ExecutionSession} from '@luxalgo/vela/plugin'
export const PINE_CHART_CONTEXT_BARS:number
export function pineChartWarmup(source:string,inputs?:Record<string,unknown>,props?:Record<string,unknown>):number
export function pineChartWindow<T extends {time:number}>(rows:T[],range?:{left:number;right:number},warmup?:number):{rows:T[];from:number;to:number;missing:number;live:boolean;first?:number;last?:number;left?:number;right?:number}
export function createPineChartSession(engine:ScriptingEngine,request:ExecutionRequest,handlers:ExecutionHandlers,options?:{source?:string}):ExecutionSession&{notifySource(change:{key?:string;time:number;closeTime?:number;closed?:boolean;changed:boolean}):Promise<void>}
