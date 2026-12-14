import type {TechnicalSpec} from '../chartData/technicalSpec.mjs'
export * from '../chartData/technicalSpec.mjs'
export function technicalPineSource(value:TechnicalSpec,bars?:import('./api').ChartBar[]):string
export function technicalAlertEvents(result:Record<string,any>,bars:Record<string,any>[],spec:TechnicalSpec,after:number):{id:string;time:number;bar_time:number;type:string;title:string;message:string;price?:number;quantity?:number;direction?:number}[]
