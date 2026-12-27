import type { ReplayLedger } from './replayLedger'
import type { ChartBar } from './generatedContracts'
import { executionQuote, executionReference, orderReached } from './executionCosts'
import { type Side, type ReplayOrder, type ReplayPosition } from './replayOrders'

type MatchAccount = Pick<ReplayLedger, 'price' | 'costs' | 'position' | 'pendingOrders' | 'onChange' | 'canMatchEntry' |
  'lastError' | 'executableQuote' | 'close' | 'settleMargin' | 'marginAt' | 'marginTrigger'> & {
  cancelAll(time: number): void
}
type Enter = (order: ReplayOrder, reference: number, time: number, fundingSince?: number) => boolean

// A single quote can cross multiple levels. Stops have priority, then nearest prices.
function orderedExits(position: ReplayPosition) {
  return [...position.exits].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'sl' ? -1 : 1
    return (a.price - b.price) * position.side * (a.kind === 'sl' ? -1 : 1)
  })
}

export function reached(account: MatchAccount, order: ReplayOrder, price: number) {
  if(order.costs?.mode==='book'){
    const quote=account.executableQuote(order.side,price,order.costs)
    return Number.isFinite(quote)&&(order.kind==='market'||(quote-order.price)*order.side*(order.kind==='stop'?-1:1)<=0)
  }
  return orderReached(order.kind,order.side,order.price,price,order.costs)
}
export function matchBar(account: MatchAccount, enter: Enter, bar: ChartBar) {
  // An instantaneous observation cannot reach into an order's future.
  // An OHLC bar may still close after an intra-bar replay edit.
  if (account.position && bar.closeTime < account.position.enteredAt) return
  if(account.costs.mode==='book'){account.price=bar.close;matchBook(account, enter, bar.closeTime);return}
  account.price = bar.open
  account.settleMargin(bar.open,bar.closeTime)
  // An opening gap is observed before the rest of the candle. Settle any
  // existing protection there before a later scale-in can reopen exposure.
  const opening = account.position
  if (opening) for (const exit of orderedExits(opening)) {
    if (!account.position) break
    if (exit.since > bar.time) continue
    const upwards = (opening.side === 1) !== (exit.kind === 'sl')
    const quoted=executionQuote(bar.open,-opening.side as Side,opening.costs)
    if (upwards ? quoted < exit.price : quoted > exit.price) continue
    opening.exits = opening.exits.filter(item => item.target !== exit.target)
    account.close(bar.closeTime, exit.kind, bar.open, exit.quantity ?? opening.quantity, exit.kind === 'tp')
  }
  let enteredHere = false
  let enteredWithFullMinute = false
  let enteredAtOpen = false
  let riskFrom=bar.open
  for (const pending of [...account.pendingOrders]) {
    if(!account.pendingOrders.includes(pending) || pending.createdAt > bar.closeTime || account.canMatchEntry?.() === false)continue
    // A newly changed order cannot use earlier, unseen parts of this minute.
    const full = pending.createdAt <= bar.time
    const upwards = (pending.side === 1) === (pending.kind === 'stop')
    const touched = reached(account, pending, full ? (upwards ? bar.high : bar.low) : bar.close)
    if (touched) {
      const atOpen = full && reached(account, pending, bar.open)
      const price = full ? (atOpen ? bar.open : executionReference(pending.price,pending.side,pending.costs)) : bar.close
      account.price=price
      if (!enter(pending, price, bar.closeTime, bar.closed ? bar.closeTime - 1 : bar.closeTime)) continue
      riskFrom=price
      account.onChange?.({ type: 'filled', time: bar.closeTime, order: pending })
      enteredAtOpen = enteredHere ? enteredAtOpen && atOpen : atOpen
      enteredHere = true
      enteredWithFullMinute ||= full
    }
  }
  account.price=bar.close
  const p = account.position
  if (!p) return
  const risks=()=>{
    const current=account.position,full=enteredWithFullMinute||!enteredHere
    if(!current?.margin)return {}
    return {adverse:account.marginTrigger(riskFrom,full?(current.side===1?bar.low:bar.high):bar.close),
      favorable:full?account.marginTrigger(riskFrom,current.side===1?bar.high:bar.low):undefined}
  }
  const liquidate=(price:number|undefined)=>price!==undefined&&account.settleMargin(price,bar.closeTime)
  // Same-minute ambiguity: stops first, then targets; within each side, nearest level first.
  const exits = orderedExits(p)
  for (const exit of exits) {
    if (!account.position) break
    if (exit.since > bar.closeTime) continue
    const exitReference=executionReference(exit.price,-p.side as Side,p.costs)
    const risk=risks()
    if(risk.adverse!==undefined&&(exit.kind==='tp'||(risk.adverse-exitReference)*p.side>=0)){
      if(liquidate(risk.adverse))break
    }else if(exit.kind==='tp'&&risk.favorable!==undefined&&(exitReference-risk.favorable)*p.side>=0&&liquidate(risk.favorable))break
    const full = exit.kind === 'sl' ? enteredWithFullMinute || exit.since <= bar.time : enteredAtOpen || !enteredHere && exit.since <= bar.time
    const stop = exit.kind === 'sl', upwards = (p.side === 1) !== stop
    const observed = executionQuote(full ? (upwards ? bar.high : bar.low) : bar.close,-p.side as Side,p.costs)
    if (upwards ? observed < exit.price : observed > exit.price) continue
    const price = full ? (upwards ? Math.max(bar.open, exitReference) : Math.min(bar.open, exitReference)) : bar.close
    p.exits = p.exits.filter(item => item.target !== exit.target)
    account.close(bar.closeTime, exit.kind, price, exit.quantity ?? p.quantity, exit.kind === 'tp')
    riskFrom=price
  }
  if(account.position){const risk=risks();if(!liquidate(risk.adverse??risk.favorable))account.settleMargin(bar.close,bar.closeTime)}
}
export function matchBook(account: MatchAccount, enter: Enter, time: number){
  if(account.position && time < account.position.enteredAt)return
  if(!Number.isFinite(account.executableQuote(1))||!Number.isFinite(account.executableQuote(-1)))return
  const at=account.marginAt(account.price)
  if(at&&at.equity<=at.required+Math.max(1,Math.abs(at.required))*1e-10){account.cancelAll(time);account.settleMargin(account.price,time);return}
  const exits=()=>{
    const position=account.position
    if(!position)return
    for(const exit of orderedExits(position)){
      if(account.position!==position||!position.exits.includes(exit)||exit.since>time)continue
      const quote=account.executableQuote(-position.side as Side,account.price,position.costs),upwards=(position.side===1)!==(exit.kind==='sl')
      if(!exit.triggered&&(upwards?quote<exit.price:quote>exit.price))continue
      if(exit.kind==='sl'&&!exit.triggered){exit.triggered=true;account.onChange?.({type:'protection',time})}
      const before=position.quantity,requested=exit.quantity
      if(!account.close(time,exit.kind,exit.kind==='tp'?exit.price:account.price,requested??before,false,exit.kind==='tp'))continue
      const filled=before-(account.position===position?position.quantity:0)
      if(account.position===position){
        if(requested!==undefined){exit.quantity=Math.min(position.quantity,Math.max(0,requested-filled));if(exit.quantity<=before*1e-12)position.exits=position.exits.filter(item=>item!==exit)}
        account.onChange?.({type:'protection',time})
      }
    }
  }
  exits()
  if(account.position?.exits.some(exit=>exit.kind==='sl'&&exit.triggered&&exit.quantity===undefined)){account.cancelAll(time);return}
  for(const order of [...account.pendingOrders])if(order.createdAt<=time&&account.canMatchEntry?.()!==false&&account.pendingOrders.includes(order)&&reached(account, order,account.price)){
    if(!enter(order,account.price,time)&&order.kind!=='limit'&&account.pendingOrders.includes(order)){
      account.pendingOrders=account.pendingOrders.filter(item=>item!==order);account.onChange?.({type:'cancelled',time,order,reason:account.lastError})
    }
  }
  exits()
  if(account.position?.exits.some(exit=>exit.kind==='sl'&&exit.triggered&&exit.quantity===undefined))account.cancelAll(time)
  if(account.position)account.settleMargin(account.price,time)
}
