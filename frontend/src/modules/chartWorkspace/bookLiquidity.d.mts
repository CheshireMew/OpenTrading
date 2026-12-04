import type {ExecutionLiquidity} from './executionCosts'
import type {BookState} from './orderBook.mjs'
export function createBookLiquidity(symbol:string,step?:string|number,now?:()=>number):ExecutionLiquidity&{update:(state:BookState)=>void}
