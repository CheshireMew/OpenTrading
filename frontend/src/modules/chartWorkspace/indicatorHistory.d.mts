export const INDICATOR_CONTEXT_BARS:number
export const INDICATOR_RIGHT_PADDING:number
export function historyIndex<T extends {time:number}>(rows:readonly T[],time:number):number
export function sameHistoryBar(left:unknown,right:unknown):boolean
export function indicatorHistoryWindow<T extends {time:number}>(rows:readonly T[],range?:{left:number;right:number},warmup?:number):{rows:T[];from:number;to:number;missing:number;live:boolean;first?:number;last?:number;left?:number;right?:number}
