import type {ChartSymbol} from './api'

export type MarginSettings={mode:'cash'|'isolated'|'cross';leverage:number;maintenance:number}
export type PositionMargin=MarginSettings&{collateral:number;funding:number}
export const PAPER_MARGIN_KEY='opentrading:paper-margin'
export const cashMargin=():MarginSettings=>({mode:'cash',leverage:1,maintenance:0})
export function validMargin(value:unknown):value is MarginSettings{
  const v=value as MarginSettings
  return !!v&&['cash','isolated','cross'].includes(v.mode)&&Number.isFinite(v.leverage)&&v.leverage>=1&&v.leverage<=100&&Number.isFinite(v.maintenance)&&v.maintenance>=0&&v.maintenance<1/v.leverage&&(v.mode!=='cash'||v.leverage===1&&v.maintenance===0)
}
export function readMargin(symbol?:ChartSymbol):MarginSettings{
  try{const value=JSON.parse(globalThis.localStorage?.getItem(PAPER_MARGIN_KEY)??'{}')[symbol?.id??''];if(validMargin(value))return {...value}}catch{}
  return cashMargin()
}
export function writeMargin(symbol:ChartSymbol,value:MarginSettings){
  if(!validMargin(value))throw new Error('Invalid margin settings')
  let saved:Record<string,MarginSettings>={}
  try{saved=JSON.parse(globalThis.localStorage.getItem(PAPER_MARGIN_KEY)??'{}')}catch{}
  globalThis.localStorage.setItem(PAPER_MARGIN_KEY,JSON.stringify({...saved,[symbol.id]:value}))
}

/** Share of a past settlement still attributable to today's open net position.
 * Exits reduce every entry proportionally; later scale-ins do not inherit old funding. */
export function retainedFundingShare(quantity:number,time:number,entries:{quantity:number;time:number;bookId?:string;fundingSince?:number}[],trades:{quantity:number;exitedAt:number;bookId?:string}[],bookId:string){
  let total=quantity,retained=quantity
  const events=[...entries.filter(row=>row.bookId===bookId&&(row.fundingSince??row.time)>=time).map(row=>({time:row.time,quantity:row.quantity,entry:true})),
    ...trades.filter(row=>row.bookId===bookId&&row.exitedAt>time).map(row=>({time:row.exitedAt,quantity:row.quantity,entry:false}))].sort((a,b)=>a.time-b.time||Number(b.entry)-Number(a.entry))
  for(const event of events){if(event.entry)total+=event.quantity;else{const closed=Math.min(total,event.quantity);retained*=total>0?1-closed/total:0;total-=closed}}
  return quantity>0?Math.max(0,Math.min(1,retained/quantity)):0
}
