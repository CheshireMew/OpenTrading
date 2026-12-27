export type MarginSettings={mode:'cash'|'isolated'|'cross';leverage:number;maintenance:number}
export type PositionMargin=MarginSettings&{collateral:number;funding:number}
export const cashMargin=():MarginSettings=>({mode:'cash',leverage:1,maintenance:0})
export function validMargin(value:unknown):value is MarginSettings{
  const v=value as MarginSettings
  return !!v&&['cash','isolated','cross'].includes(v.mode)&&Number.isFinite(v.leverage)&&v.leverage>=1&&v.leverage<=100&&Number.isFinite(v.maintenance)&&v.maintenance>=0&&v.maintenance<1/v.leverage&&(v.mode!=='cash'||v.leverage===1&&v.maintenance===0)
}

/** Keep enough initial margin for both maintenance and the taker fee. */
export function marginAllowsFees(value: MarginSettings, taker: number) {
  return validMargin(value) && (value.mode === 'cash' || value.maintenance + taker < 1 / value.leverage)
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
