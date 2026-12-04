import {bookDecimal,bookDecimalString} from './orderBook.mjs'

const power=n=>10n**BigInt(n)
const units=(value,scale)=>{const parsed=bookDecimal(value);return parsed.units*power(scale-parsed.scale)}
/** Visible Level 2 liquidity only. A newer snapshot replenishes its own levels;
 * repeated observations of the same exchange sequence never replenish fills. */
export function createBookLiquidity(symbol,step='0.00000001',now=Date.now){
  const lot=bookDecimal(step)
  if(lot.units<=0n)throw Error('Invalid quantity step')
  let book,observedAt=0,generation=0,remaining,sequence=-1n
  const plans=new WeakMap()
  const fresh=()=>book&&now()-Math.min(book.receivedAt,observedAt)<=5000&&book.receivedAt<=now()+5000
  function update(state){
    if(state.status!=='live'||state.book?.symbol!==symbol){book=remaining=undefined;sequence=-1n;generation++;return}
    const next=BigInt(state.book.sequence)
    if(next<sequence)return
    if(next!==sequence){
      sequence=next;generation++
      remaining={bids:state.book.bids.map(row=>row.quantity),asks:state.book.asks.map(row=>row.quantity)}
    }
    book=state.book;observedAt=state.observedAt
  }
  const quote=side=>fresh()?Number((side===1?book.asks:book.bids)[0].price):undefined
  function plan(side,quantity,limit){
    if(![1,-1].includes(side)||!Number.isFinite(quantity)||quantity<=0||limit!==undefined&&(!Number.isFinite(limit)||limit<=0)||!fresh())return
    const name=side===1?'asks':'bids',rows=book[name],available=remaining[name]
    const scale=Math.max(lot.scale,bookDecimal(quantity).scale,...available.map(value=>bookDecimal(value).scale))
    const increment=lot.units*power(scale-lot.scale),requested=units(quantity,scale)/increment*increment
    const eligible=rows.map((row,index)=>({row,index,quantity:units(available[index],scale)})).filter(({row})=>limit===undefined||(Number(row.price)-limit)*side<=0)
    const sum=eligible.reduce((total,row)=>total+row.quantity,0n)
    let outstanding=(requested<sum?requested:sum)/increment*increment
    if(outstanding<=0n)return
    const total=outstanding,takes=[],levels=[];let notional=0
    for(const {row,index,quantity:availableUnits} of eligible){
      const taken=availableUnits<outstanding?availableUnits:outstanding
      if(taken<=0n)continue
      const amount=Number(bookDecimalString(taken,scale)),price=Number(row.price)
      takes.push({index,taken,scale});levels.push({price,quantity:amount,available:Number(row.quantity)})
      notional+=price*amount;outstanding-=taken;if(outstanding===0n)break
    }
    const amount=Number(bookDecimalString(total,scale)),price=notional/amount,bid=Number(book.bids[0].price),ask=Number(book.asks[0].price),referencePrice=(bid+ask)/2,best=side===1?ask:bid
    const result={quantity:amount,execution:{referencePrice,price,spreadCost:Math.abs(best-referencePrice)*amount,slippageCost:0,impactCost:Math.max(0,(price-best)*side)*amount,
      book:{symbol,sequence:book.sequence,observedAt:book.receivedAt,bid,ask,levels}}}
    plans.set(result,{generation,name,takes});return result
  }
  function commit(plan){
    const reservation=plans.get(plan)
    if(!reservation||reservation.generation!==generation||!fresh())return false
    const {name,takes}=reservation
    if(takes.some(({index,taken,scale})=>units(remaining[name][index],scale)<taken))return false
    for(const {index,taken,scale} of takes)remaining[name][index]=bookDecimalString(units(remaining[name][index],scale)-taken,scale)
    plans.delete(plan);return true
  }
  return {update,quote,plan,commit}
}
