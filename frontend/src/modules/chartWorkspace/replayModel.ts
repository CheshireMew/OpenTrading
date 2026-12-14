import type { ChartBar } from './generatedContracts'
import { validCosts, validExecutionFill, hasPriceCosts, executionFill, executionQuote, openingFillCost, type ExecutionFill } from './executionCosts'
import { validMargin } from './paperMargin'
import { periodStart, periodEnd, periodDuration } from './intervals.mjs'
import { type Side, type OrderKind, type ExitTarget, type OrderTarget, isEntryTarget, type ExitKind, type OrderProtection, type ReplayExit, type ReplayOrder, type ReplayEntry } from './replayOrders'
import { ReplayLedger } from './replayLedger'
import { matchBar, matchBook, reached } from './replayMatching'
export * from './replayOrders'
export { periodStart, periodEnd, periodDuration }

export const MINUTE = 60_000
export function replayDateInput(time: number, timeZone: string, seconds = false) {
  const parts = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', ...(seconds?{second:'2-digit' as const}:{}), hourCycle: 'h23' }).formatToParts(time)
  const value = (name: string) => parts.find(part => part.type === name)?.value
  return `${value('year')}-${value('month')}-${value('day')}T${value('hour')}:${value('minute')}${seconds?':'+value('second'):''}`
}
export function replayDateTime(value: string, timeZone: string) {
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(value))return NaN
  const seconds=value.length===19,utc=(text:string)=>Date.parse(text+(seconds?'Z':':00Z'))
  const wall = utc(value)
  if (!Number.isFinite(wall)) return NaN
  let time = wall
  for (let i = 0; i < 3; i++) {
    const shown = utc(replayDateInput(time, timeZone,seconds))
    time += wall - shown
  }
  return replayDateInput(time, timeZone,seconds) === value ? time : NaN
}
export function aggregateMinute(previous: ChartBar | undefined, minute: ChartBar, timeframe: string, offset = 0, bounds?:{time:number;closeTime:number}): ChartBar {
  const time = bounds?.time??periodStart(minute.time,timeframe,offset,minute.sessionStart,minute.sessionEnd),closeTime=bounds?.closeTime??periodEnd(minute.time,timeframe,offset,minute.sessionStart,minute.sessionEnd)
  const same = previous?.time === time
  return { time, closeTime, open: same ? previous!.open : minute.open,
    high: same ? Math.max(previous!.high, minute.high) : minute.high,
    low: same ? Math.min(previous!.low, minute.low) : minute.low,
    close: minute.close, volume: (same ? previous!.volume ?? 0 : 0) + (minute.volume ?? 0),
    closed: minute.closeTime >= closeTime,sessionStart:bounds&&same?previous?.sessionStart:minute.sessionStart,sessionEnd:bounds?.closeTime??minute.sessionEnd,closeOnly:!!(same&&previous?.closeOnly)||!!minute.closeOnly }
}

/** Schedules one source candle per beat. It never produces a historical timestamp. */
export class ReplayPacer {
  private anchor = 0
  private progress = 0
  speed = 1
  running = false
  private earned(tick: number) { return Math.min(1, this.progress + (this.running ? Math.max(0, tick - this.anchor) * this.speed / 1000 : 0)) }
  delay(tick: number) { return (1 - this.earned(tick)) * 1000 / this.speed }
  reset(tick: number) { this.progress = 0; this.anchor = tick }
  play(tick: number) { this.anchor = tick; this.running = true }
  pause(tick: number) { this.progress = this.earned(tick); this.anchor = tick; this.running = false }
  setSpeed(speed: number, tick: number) {
    if (!Number.isFinite(speed) || speed <= 0) throw new Error('Invalid replay speed')
    this.progress = this.earned(tick); this.anchor = tick; this.speed = speed
  }
}

/** One net position; optional isolated margin keeps each book's collateral separate. */
export class ReplayAccount extends ReplayLedger {
  entryOrder(target: OrderTarget) {
    return target === 'entry' ? (!this.position ? this.pending ?? this.draft : undefined)
      : target.startsWith('order:') ? this.pendingOrders.find(order => order.id === target.slice(6)) : undefined
  }
  prepare(side: Side, kind: OrderKind, price: number, quantity: number, time: number) {
    this.lastError = ''
    if(!validCosts(this.costs)||!Number.isFinite(this.pointValue)||this.pointValue<=0)return this.fail('paperInvalidCosts')
    if(this.costs.mode==='book'&&!Number.isFinite(this.executableQuote(side)))return this.fail('paperBookUnavailable')
    if(!validMargin(this.margin)||this.margin.mode!=='cash'&&this.margin.maintenance+(this.costs.taker??0)>=1/this.margin.leverage)return this.fail('paperInvalidMargin')
    if (this.draft || ![1, -1].includes(side) || !['market', 'limit', 'stop'].includes(kind)
      || !Number.isFinite(price) || price <= 0 || !Number.isFinite(quantity) || quantity <= 0) return this.fail('replayInvalidOrder')
    if (this.side !== undefined && this.side !== side) return this.fail('paperOppositeSide')
    if (kind === 'stop' && (price - this.executableQuote(side)) * side <= 0) return this.fail(side === 1 ? 'paperBuyStopAbove' : 'paperSellStopBelow')
    this.draft = { id: this.nextId(), side, kind, price: kind === 'market' ? this.price : price, quantity, createdAt: time, exits: [], costs: { ...this.costs },margin:{...this.margin} }
    return true
  }
  place(side: Side, kind: OrderKind, price: number, quantity: number, time: number, protection: OrderProtection = {}) {
    this.lastError = ''
    if (this.position && this.position.side !== side) {
      if (protection.takeProfit !== undefined || protection.stopLoss !== undefined) return this.fail('paperExitProtectionInvalid')
      return this.reduce(kind, price, quantity, time)
    }
    if (this.draft || !this.prepare(side, kind, price, quantity, time)) return false
    for (const [kind, level] of [['tp', protection.takeProfit], ['sl', protection.stopLoss]] as const) {
      if (level === undefined) continue
      if (!this.validExit(kind, level, this.draft!.price, side)) { this.draft = undefined; return this.fail('paperInvalidProtection') }
      this.draft!.exits.push({ target: `exit:${++this.sequence}`, kind, price: level, since: time })
    }
    if (this.submit(time)) return true
    this.draft = undefined
    return false
  }
  private reduce(kind: OrderKind, price: number, quantity: number, time: number) {
    const p = this.position!
    if(p.costs?.mode==='book'){
      if(!Number.isFinite(quantity)||quantity<=0||!Number.isFinite(price)||price<=0)return this.fail('replayInvalidOrder')
      quantity=Math.min(quantity,p.quantity)
      const side=-p.side as Side,quote=this.executableQuote(side,this.price,p.costs)
      if(!Number.isFinite(quote))return this.fail('paperBookUnavailable')
      if(kind==='stop'&&(price-quote)*p.side>=0)return this.fail(p.side===1?'paperSellStopBelow':'paperBuyStopAbove')
      if(kind==='market')return this.close(time,'manual',this.price,quantity)
      const exit:ReplayExit={target:`exit:${++this.sequence}`,kind:kind==='limit'?'tp':'sl',price,quantity,since:time}
      p.exits.push(exit);this.onChange?.({type:'protection',time});this.consumeBook(time);return true
    }
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price <= 0) return this.fail('replayInvalidOrder')
    quantity = Math.min(quantity, p.quantity)
    const order = { kind, side: -p.side as Side, price, quantity, createdAt: time, exits: [],costs:p.costs }
    if (kind === 'stop' && (price - executionQuote(this.price,-p.side as Side,p.costs)) * p.side >= 0) return this.fail(p.side === 1 ? 'paperSellStopBelow' : 'paperBuyStopAbove')
    if (reached(this, order, this.price)) return this.close(time, 'manual', this.price, quantity,false,kind==='limit')
    else {
      p.exits.push({ target: `exit:${++this.sequence}`, kind: kind === 'limit' ? 'tp' : 'sl', price, quantity, since: time })
      this.onChange?.({ type: 'protection', time })
    }
    return true
  }
  private entryFailure(order:ReplayOrder,reference:number,credit=0,planned?:ExecutionFill){
    const fill=planned??executionFill(reference,order.side,order.quantity,order.costs,order.kind==='limit',this.pointValue)
    if(!validExecutionFill(fill,order.quantity,order.side,fill.price,this.pointValue))return 'paperInvalidCosts'
    const requiredCost=planned?openingFillCost(reference,fill.price,order.side,order.quantity,order.margin?.leverage??1,order.margin?.mode==='cross',order.feeRate??0,this.pointValue):this.orderCost(order,reference)
    if(!this.affordable(requiredCost,credit))return 'paperInsufficientFunds'
    const margin=order.margin
    if(margin&&margin.mode!=='cash'&&hasPriceCosts(order.costs)){
      const old=this.position,quantity=(old?.quantity??0)+order.quantity
      const average=((old?.price??0)*(old?.quantity??0)+fill.price*order.quantity)/quantity
      const required=quantity*reference*this.pointValue*margin.maintenance+this.closingCosts(order.side,quantity,reference,old?.costs??order.costs)
      const portfolio=margin.mode==='cross'?this.crossPortfolio:undefined
      const equity=portfolio?portfolio.equity+(reference-this.price)*(old?.side??order.side)*(old?.quantity??0)*this.pointValue
        -((fill.price-reference)*order.side*order.quantity+fill.price*order.quantity*(order.feeRate??0))*this.pointValue
        :(old?.margin?.collateral??0)-(old?.margin?.funding??0)+(fill.price*order.quantity/margin.leverage+(reference-average)*order.side*quantity)*this.pointValue
      const total=required+(portfolio?portfolio.maintenance-this.positionRequirement(this.price):0)
      if(equity<=total+Math.max(1,Math.abs(total))*1e-10)return 'paperInsufficientMargin'
    }
    return undefined
  }
  private enter(pending: ReplayOrder, reference: number, time: number, fundingSince = time) {
    const book=pending.costs?.mode==='book',plan=book?this.liquidity?.plan(pending.side,pending.quantity,pending.kind==='limit'?pending.price:undefined):undefined
    if(book&&!plan){this.lastError=Number.isFinite(this.executableQuote(pending.side))?'paperBookNoLiquidity':'paperBookUnavailable';return false}
    const quantity=plan?.quantity??pending.quantity,remaining=Number((pending.quantity-quantity).toPrecision(15)),keep=book&&pending.kind==='limit'&&remaining>pending.quantity*1e-12
    const order=plan?{...pending,quantity,exits:pending.exits.map(exit=>({...exit,...(exit.quantity!==undefined?{quantity:Math.min(exit.quantity,quantity)}:{})}))}:pending
    const credit=this.pendingOrders.includes(pending)?this.reservation(pending)-(keep?this.reservation({...pending,quantity:remaining}):0):0
    const failure=this.entryFailure(order,reference,credit,plan?.execution)
    if (failure) {
      this.pendingOrders = this.pendingOrders.filter(item => item !== pending)
      this.lastError = failure
      this.onChange?.({ type: 'rejected', time, order, reason: this.lastError })
      return false
    }
    if(plan&&!this.liquidity!.commit(plan))return this.fail('paperBookUnavailable')
    if(keep){
      pending.quantity=remaining
      pending.exits=pending.exits.map(exit=>({...exit,...(exit.quantity!==undefined?{quantity:Math.max(0,exit.quantity-quantity)}:{})})).filter(exit=>exit.quantity!==0)
    }else this.pendingOrders = this.pendingOrders.filter(item => item !== pending)
    const fill=plan?.execution??executionFill(reference,order.side,order.quantity,order.costs,order.kind==='limit',this.pointValue),price=fill.price
    const fee = price * order.quantity * this.pointValue * (order.feeRate ?? 0)
    const entry: ReplayEntry = { orderId: order.id!, side: order.side, kind: order.kind, price, quantity: order.quantity, time,
      ...(book?{fillId:this.nextId()}:{}),
      fee, bookId: order.bookId, fundingEnabled: order.costs?.funding ?? false, fundingSince,...(hasPriceCosts(order.costs)?{execution:fill}:{}) }
    this.entries.push(entry); this.entryLedger.push(entry)
    if (this.position) {
      const p = this.position, quantity = p.quantity + order.quantity
      if(p.entryExecution||entry.execution){
        const before=p.entryExecution??executionFill(p.price,p.side,p.quantity)
        p.entryExecution={referencePrice:(before.referencePrice*p.quantity+fill.referencePrice*order.quantity)/quantity,price:(p.price*p.quantity+price*order.quantity)/quantity,
          spreadCost:before.spreadCost+fill.spreadCost,slippageCost:before.slippageCost+fill.slippageCost,impactCost:before.impactCost+fill.impactCost}
      }
      p.price = (p.price * p.quantity + price * order.quantity) / quantity; p.quantity = quantity
      p.entryFee = (p.entryFee ?? 0) + fee
      if(p.margin)p.margin.collateral+=price*order.quantity*this.pointValue/p.margin.leverage
      for (const exit of order.exits) {
        if (exit.quantity === undefined) p.exits = p.exits.filter(old => old.kind !== exit.kind || old.quantity !== undefined)
        const existing=p.exits.find(old=>old.target===exit.target)
        if(existing&&existing.quantity!==undefined&&exit.quantity!==undefined)existing.quantity+=exit.quantity
        else p.exits.push({ ...exit, since: time })
      }
    } else this.position = { side: order.side, quantity: order.quantity, price, enteredAt: time, entryFee: fee, costs: order.costs, bookId: order.bookId,
      ...(entry.execution?{entryExecution:fill}:{}),
      ...(order.margin&&order.margin.mode!=='cash'?{margin:{...order.margin,collateral:price*order.quantity*this.pointValue/order.margin.leverage,funding:0}}:{}),
      exits: order.exits.map(exit => ({ ...exit, since: time })) }
    if(book){
      this.lastError='';this.onChange?.({type:'filled',time,order})
      if(!keep&&remaining>quantity*1e-12)this.onChange?.({type:'cancelled',time,order:{...pending,quantity:remaining},reason:'paperBookRemainderCancelled'})
    }
    return true
  }
  submit(time: number) {
    const order = this.draft
    if (!order || !(this.price > 0) || !Number.isFinite(order.quantity) || order.quantity <= 0) return this.fail('replayInvalidOrder')
    if(order.costs?.mode==='book'){
      order.feeRate=order.costs.taker
      if(order.kind==='market')order.price=this.price
      if (!this.validProtection(order)) return this.fail('paperInvalidProtection')
      if(order.kind!=='market'&&!this.affordable(this.reservation(order))){this.draft=undefined;this.onChange?.({type:'rejected',time,order,reason:'paperInsufficientFunds'});return this.fail('paperInsufficientFunds')}
      if(!this.position&&!this.pending)this.entries=[]
      order.bookId=this.position?.bookId??this.pending?.bookId??order.id;order.createdAt=time
      this.pendingOrders.push(order);this.draft=undefined;this.onChange?.({type:'placed',time,order:{...order,exits:order.exits.map(exit=>({...exit}))}})
      if(reached(this, order,this.price)&&!this.enter(order,this.price,time)){
        if(order.kind==='limit'&&this.pendingOrders.includes(order)){this.lastError='';return true}
        if(this.pendingOrders.includes(order)){this.pendingOrders=this.pendingOrders.filter(item=>item!==order);this.onChange?.({type:'rejected',time,order,reason:this.lastError})}
        return false
      }
      if(this.position)this.consumeBook(time)
      return true
    }
    if (order.kind === 'market') order.price = this.price
    order.feeRate = order.kind === 'limit' && !reached(this, order, this.price) ? order.costs?.maker ?? 0 : order.costs?.taker ?? 0
    if (!this.validProtection(order)) return this.fail('paperInvalidProtection')
    const ready=reached(this, order,this.price),failure=ready?this.entryFailure(order,this.price):!this.affordable(this.reservation(order))?'paperInsufficientFunds':undefined
    if (failure) {
      this.draft = undefined
      this.lastError = failure
      this.onChange?.({ type: 'rejected', time, order, reason: this.lastError })
      return false
    }
    if (!this.position && !this.pending) this.entries = []
    order.bookId = this.position?.bookId ?? this.pending?.bookId ?? order.id
    order.createdAt = time
    const placed = { ...order, exits: order.exits.map(exit => ({ ...exit })) }
    // Put the order in the book first so its reservation is counted exactly once.
    this.pendingOrders.push(order)
    if (ready&&!this.enter(order, this.price, time)){this.draft=undefined;return false}
    this.draft = undefined
    this.onChange?.({ type: 'placed', time, order: placed })
    // Price improvement can put an attached stop beyond the actual fill. Apply
    // it to this known price immediately, even if no later quote arrives.
    if (this.position) this.quote(this.price, time)
    return true
  }
  move(target: OrderTarget, price: number, time: number) {
    this.lastError = ''
    if (!Number.isFinite(price) || price <= 0) return false
    if (isEntryTarget(target)) {
      const order = this.entryOrder(target)
      if (!order || order.kind === 'market') return false
      if(order.costs?.mode==='book'){
        if(order.exits.some(exit=>!this.validExit(exit.kind,exit.price,price,order.side)))return false
        if(!this.affordable(this.reservation(order,price),this.reservation(order)))return this.fail('paperInsufficientFunds')
        order.price=price;order.createdAt=time;this.onChange?.({type:'moved',time,order});this.consumeBook(time);return true
      }
      if (order.exits.some(exit => !this.validExit(exit.kind, exit.price, price, order.side))) return false
      const credit = this.pendingOrders.includes(order) ? this.reservation(order) : 0
      const feeRate = order.kind === 'limit' && !reached(this, { ...order, price }, this.price) ? order.costs?.maker ?? 0 : order.costs?.taker ?? 0
      const ready=reached(this, {...order,price},this.price)
      const failure=ready?this.entryFailure({...order,price,feeRate},this.price,credit):!this.affordable(this.reservation({...order,feeRate},price),credit)?'paperInsufficientFunds':undefined
      if(failure)return this.fail(failure)
      order.feeRate = feeRate
      order.price = price; order.createdAt = time
      if (this.pendingOrders.includes(order) && reached(this, order, this.price)) this.enter(order, this.price, time)
      this.onChange?.({ type: 'moved', time, order })
      if (this.position) this.quote(this.price, time)
    } else {
      const exit = this.exitOwner(target)?.exits.find(exit => exit.target === target)
      return !!exit && this.updateExit(target, price, exit.quantity, time)
    }
    return true
  }
  exitOwner(target: OrderTarget) { return [this.position, ...this.pendingOrders, this.draft].find(order => order?.exits.some(exit => exit.target === target)) }
  private reference() { const order = this.order; return this.position || this.draft?.kind === 'market' ? this.price : order?.price ?? this.price }
  private validExit(kind: ExitKind, price: number, reference: number, side: Side) {
    return Number.isFinite(price) && price > 0 && (price - reference) * side * (kind === 'tp' ? 1 : -1) > 0
  }
  private validProtection(order: ReplayOrder) {
    return order.exits.every(exit => this.validExit(exit.kind, exit.price, order.price, order.side)
      && this.validQuantity(exit.quantity, order.quantity))
  }
  private validQuantity(quantity: number | undefined, available: number) {
    return quantity === undefined || (Number.isFinite(quantity) && quantity > 0 && quantity <= available)
  }
  exitKind(price: number): ExitKind | undefined {
    const order = this.order
    if (!order || !Number.isFinite(price) || price <= 0) return
    const delta = (price - this.reference()) * order.side
    return delta > 0 ? 'tp' : delta < 0 ? 'sl' : undefined
  }
  addExit(price: number, time: number, quantity?: number): ExitTarget | undefined {
    this.lastError = ''
    const order = this.order, kind = this.exitKind(price)
    if (!order || !kind || !this.validQuantity(quantity, order.quantity)) return
    const protection = quantity === undefined ? order.exits.find(exit => exit.kind === kind && exit.quantity === undefined) : undefined
    if (protection) { this.updateExit(protection.target, price, undefined, time); return protection.target }
    const target: ExitTarget = `exit:${++this.sequence}`
    order.exits.push({ target, kind, price, quantity, since: time })
    this.onChange?.({ type: 'protection', time })
    return target
  }
  setProtection(protection: OrderProtection, time: number) {
    const order = this.order
    if (!order) return this.fail('replayInvalidOrder')
    const levels = [['tp', protection.takeProfit], ['sl', protection.stopLoss]] as const
    if (levels.some(([kind, price]) => price !== undefined && !this.validExit(kind, price, this.reference(), order.side))) return this.fail('paperInvalidProtection')
    const exits = order.exits.filter(exit => exit.quantity !== undefined)
    for (const [kind, price] of levels) if (price !== undefined) {
      const old = order.exits.find(exit => exit.kind === kind && exit.quantity === undefined)
      exits.push({ target: old?.target ?? `exit:${++this.sequence}`, kind, price, since: old?.price === price ? old.since : time })
    }
    order.exits = exits; this.lastError = ''; this.onChange?.({ type: 'protection', time }); return true
  }
  updateExit(target: ExitTarget, price: number, quantity: number | undefined, time: number) {
    this.lastError = ''
    const order = this.exitOwner(target), exit = order?.exits.find(exit => exit.target === target)
    const reference = order === this.position ? this.price : order?.price ?? this.price
    if (!order || !exit || !this.validExit(exit.kind, price, reference, order.side) || !this.validQuantity(quantity, order.quantity)) return false
    if (exit.price !== price || exit.quantity !== quantity) {exit.since = time;delete exit.triggered}
    exit.price = price; exit.quantity = quantity
    this.onChange?.({ type: 'protection', time })
    return true
  }
  cancel(target: OrderTarget, time = Date.now()) {
    this.lastError = ''
    if (isEntryTarget(target)) {
      const order = target === 'entry' ? this.pending ?? this.draft : this.entryOrder(target)
      if (!order) return
      if (this.draft === order) this.draft = undefined
      this.pendingOrders = this.pendingOrders.filter(item => item !== order)
      this.onChange?.({ type: 'cancelled', time, order }); return
    }
    const order = this.exitOwner(target)
    if (order) { order.exits = order.exits.filter(exit => exit.target !== target); this.onChange?.({ type: 'protection', time }) }
  }
  cancelAll(time = Date.now()) { for (const order of [...this.pendingOrders]) this.cancel(`order:${order.id}`, time) }
  /** A live update only reveals this quote, never the earlier wick of its candle. */
  quote(price: number, time: number) {
    if (!Number.isFinite(price) || price <= 0) return
    this.consume({ time, closeTime: time, open: price, high: price, low: price, close: price, volume: 0, closed: false })
  }
  consume(bar: ChartBar) {
    matchBar(this, this.enter.bind(this), bar)
  }
  private consumeBook(time: number) {
    matchBook(this, this.enter.bind(this), time)
  }
}
