export const customIntervalLimits:Record<string,number>
export const tickTimeframes:readonly ['1T','10T','100T','1000T']
export function isTickTimeframe(value:unknown):value is '1T'|'10T'|'100T'|'1000T'
export function backendTimeframe(value:string):string
export function velaTimeframe(value:string):string
export function supportsTimeframe(info:{timeframes:string[];metadata?:Record<string,any>}|undefined,value:string):boolean
export function hasTradingSessions(info:{market:string;exchange:string;metadata?:Record<string,any>}):boolean
export function candleOffset(info: { metadata?: Record<string, unknown> } | undefined, timeframe: string): number
export function replaySourceTimeframe(info:{timeframes:string[]}):string
export function periodDuration(value:string):number
export function periodStart(time:number,value:string,offset?:number,sessionStart?:number|null,sessionEnd?:number|null):number
export function periodEnd(time:number,value:string,offset?:number,sessionStart?:number|null,sessionEnd?:number|null):number
