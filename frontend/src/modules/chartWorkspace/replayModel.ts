import type { ChartBar } from './generatedContracts'
import { zeroCosts,validCosts,validExecutionFill,hasPriceCosts,executionFill,executionQuote,executionReference,executionShare,openingCost,openingFillCost,closingCost,orderReached, type ExecutionFill, type ExecutionCosts, type ExecutionLiquidity, type FundingPayment, type FundingRate } from './executionCosts'
import {cashMargin,validMargin,retainedFundingShare,type MarginSettings,type PositionMargin} from './paperMargin'
import {periodStart,periodEnd,periodDuration} from './intervals.mjs'
export {periodStart,periodEnd,periodDuration}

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
export type Side = 1 | -1
export type OrderKind = 'market' | 'limit' | 'stop'
export type ExitTarget = `exit:${number}`
export type EntryTarget = `order:${string}`
export type OrderTarget = 'entry' | EntryTarget | ExitTarget
export const isEntryTarget = (target: OrderTarget): target is 'entry' | EntryTarget => target === 'entry' || target.startsWith('order:')
export type ExitKind = 'tp' | 'sl'
export type OrderProtection = { takeProfit?: number; stopLoss?: number }
export interface ReplayExit {
  target: ExitTarget; kind: ExitKind; price: number; since: number
  /** Undefined follows the entire remaining position; a number closes that many units. */
  quantity?: number
  triggered?:boolean
}
export interface ReplayOrder {
  id?: string
  side: Side; kind: OrderKind; price: number; quantity: number; createdAt: number
  exits: ReplayExit[]
  costs?: ExecutionCosts; feeRate?: number; bookId?: string
  margin?: MarginSettings
}
export interface ReplayEntry {
  orderId: string; side: Side; kind: OrderKind; price: number; quantity: number; time: number
  fillId?:string
  fee?: number; bookId?: string; fundingEnabled?: boolean; fundingSince?: number
  execution?:ExecutionFill
}
export interface ReplayPosition {
  side: Side; price: number; quantity: number; enteredAt: number
  exits: ReplayExit[]
  entryFee?: number; costs?: ExecutionCosts; bookId?: string
  entryExecution?:ExecutionFill
  margin?: PositionMargin
}
export interface ReplayTrade {
  side: Side; quantity: number; entry: number; exit: number; enteredAt: number; exitedAt: number
  profit: number; reason: 'manual' | 'tp' | 'sl' | 'liquidation'
  grossProfit?: number; entryFee?: number; exitFee?: number; bookId?: string
  entryExecution?:ExecutionFill;exitExecution?:ExecutionFill
}
export type AccountChange = {
  type: 'placed' | 'filled' | 'moved' | 'protection' | 'cancelled' | 'rejected' | 'closed' | 'reset' | 'funding'
  time: number
  order?: ReplayOrder
  reason?: string
  funding?: FundingPayment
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
export class ReplayAccount {
  onChange?: (change: AccountChange) => void
  availableFunds?: () => number
  marginPortfolio?:()=>{equity:number;maintenance:number}
  onMarginCall?:(time:number)=>void
  initialBalance = 100_000
  /** Settlement-currency value of one displayed price point per contract. */
  pointValue = 1
  draft?: ReplayOrder
  pendingOrders: ReplayOrder[] = []
  position?: ReplayPosition
  entries: ReplayEntry[] = []
  trades: ReplayTrade[] = []
  entryLedger: ReplayEntry[] = []
  funding: FundingPayment[] = []
  costs: ExecutionCosts = zeroCosts()
  /** Runtime-only liquidity; snapshots retain fills, never a stale live book. */
  liquidity?:ExecutionLiquidity
  liquidityRevision=0
  margin:MarginSettings=cashMargin()
  price = 0
  private closedProfit = 0
  history = {profit:0,fees:0,funding:0,costs:{spread:0,slippage:0,impact:0}}
  lastError = ''
  private sequence = 0
  private orderSequence = 0
  get pending() { return this.pendingOrders[0] }
  get order() { return this.position ?? this.pending ?? this.draft }
  get side() { return this.position?.side ?? this.pending?.side }
  get used() { const p=this.position;return p?p.margin?p.margin.mode==='cross'?p.quantity*this.price*this.pointValue/p.margin.leverage:p.margin.collateral-p.margin.funding:p.quantity*p.price*this.pointValue:0 }
  get reserved() { return this.pendingOrders.reduce((sum, order) => sum + this.reservation(order), 0) }
  get realized() { return this.closedProfit - this.history.funding - (this.position?.entryFee ?? 0) - this.funding.reduce((sum, row) => sum + row.payment, 0) }
  get fees() { return this.history.fees + this.trades.reduce((sum, row) => sum + (row.entryFee ?? 0) + (row.exitFee ?? 0), 0) + (this.position?.entryFee ?? 0) }
  get priceCosts(){
    const fills=[...this.entryLedger.map(row=>row.execution),...this.trades.map(row=>row.exitExecution)]
    return {spread:this.history.costs.spread+fills.reduce((sum,fill)=>sum+(fill?.spreadCost??0),0),slippage:this.history.costs.slippage+fills.reduce((sum,fill)=>sum+(fill?.slippageCost??0),0),impact:this.history.costs.impact+fills.reduce((sum,fill)=>sum+(fill?.impactCost??0),0)}
  }
  get balance() { return this.initialBalance + this.realized }
  get available() { return this.availableFunds?.() ?? this.balance+(this.position?.margin?.mode==='cross'?this.unrealized:0) - this.used - this.reserved }
  get equity() { return this.balance + this.unrealized }
  get unrealized() { const p = this.position; return p ? (this.price - p.price) * p.side * p.quantity * this.pointValue : 0 }
  get executableUnrealized(){const estimate=this.estimateClose();return estimate?estimate.remaining>estimate.quantity*1e-12?NaN:estimate.grossProfit-estimate.fee:this.position?.costs?.mode==='book'?NaN:0}
  get marginEquity(){const p=this.position;return p?.margin?p.margin.mode==='cross'?this.crossPortfolio.equity:p.margin.collateral-p.margin.funding+this.unrealized:undefined}
  private get crossPortfolio(){return this.marginPortfolio?.()??{equity:this.equity,maintenance:this.positionRequirement(this.price)}}
  get maintenanceMargin(){const p=this.position;return p?.margin?p.quantity*this.price*this.pointValue*p.margin.maintenance:0}
  private closingCosts(side:Side,quantity:number,reference:number,costs?:ExecutionCosts){
    void this.liquidityRevision
    if(costs?.mode==='book'){
      const plan=this.liquidity?.plan(-side as Side,quantity)
      if(plan){
        const fill=plan.execution,price=plan.quantity+quantity*1e-12<quantity?fill.book!.levels[fill.book!.levels.length-1]!.price:fill.price
        const ratio=price/fill.referencePrice
        return reference*quantity*this.pointValue*(Math.max(0,(ratio-1)*-side)+ratio*costs.taker)
      }
    }
    return closingCost(side,quantity,reference,costs,this.pointValue)
  }
  private positionRequirement(price:number){const p=this.position;return p?.margin?p.quantity*price*this.pointValue*p.margin.maintenance+this.closingCosts(p.side,p.quantity,price,p.costs):0}
  get marginRequirement(){return this.position?.margin?.mode==='cross'?this.crossPortfolio.maintenance:this.positionRequirement(this.price)}
  estimateClose(quantity=this.position?.quantity??0,reference=this.price,limit=false,maker=limit){
    void this.liquidityRevision
    const p=this.position
    if(!p||!(quantity>0)||!(reference>0))return
    quantity=Math.min(quantity,p.quantity)
    const requested=quantity,book=p.costs?.mode==='book',plan=book?this.liquidity?.plan(-p.side as Side,quantity,limit?reference:undefined):undefined
    if(book&&!plan)return
    if(plan)quantity=plan.quantity
    const fill=plan?.execution??executionFill(reference,-p.side as Side,quantity,p.costs,limit,this.pointValue),fee=fill.price*quantity*this.pointValue*(!book&&maker?p.costs?.maker??0:p.costs?.taker??0)
    const grossProfit=(fill.price-p.price)*quantity*p.side*this.pointValue
    return {fill,fee,grossProfit,profit:grossProfit-(p.entryFee??0)*quantity/p.quantity-fee,quantity,remaining:Math.max(0,requested-quantity),plan}
  }
  executableQuote(side:Side,reference=this.price,costs=this.costs){
    void this.liquidityRevision
    return costs.mode==='book'?this.liquidity?.quote(side)??NaN:executionQuote(reference,side,costs)
  }
  get liquidationPrice(){
    const p=this.position,m=p?.margin
    if(!p||!m)return undefined
    const portfolio=m.mode==='cross'?this.crossPortfolio:undefined
    const otherEquity=portfolio?portfolio.equity-this.unrealized:m.collateral-m.funding
    const otherMaintenance=portfolio?portfolio.maintenance-this.positionRequirement(this.price):0
    if(hasPriceCosts(p.costs)){
      const gap=(price:number)=>otherEquity+(price-p.price)*p.side*p.quantity*this.pointValue-otherMaintenance-p.quantity*price*this.pointValue*m.maintenance-this.closingCosts(p.side,p.quantity,price,p.costs)
      if(gap(this.price)<=0)return this.price
      let low=0,high=this.price,lower=p.side===1&&gap(0)<0
      if(!lower&&p.side===1&&(m.maintenance===0||!p.costs?.impactDepth&&gap(this.price)>=gap(0)))return undefined
      if(!lower){low=this.price;high=Math.max(this.price,p.price,1)*2;for(let i=0;i<64&&gap(high)>0;i++)high*=2;if(!Number.isFinite(high)||!Number.isFinite(gap(high))||gap(high)>0)return undefined}
      for(let i=0;i<80;i++){const mid=(low+high)/2;if((gap(mid)>0)===lower)high=mid;else low=mid}
      return (low+high)/2
    }
    const price=(p.side*p.price*p.quantity*this.pointValue-otherEquity+otherMaintenance)/(p.quantity*this.pointValue*(p.side-m.maintenance-(p.costs?.taker??0)))
    return Number.isFinite(price)&&price>0?price:undefined
  }
  reset(price = 0) {
    this.onChange?.({ type: 'reset', time: 0 }); this.draft = this.position = undefined
    this.pendingOrders = []; this.entries = []; this.entryLedger = []; this.funding = []; this.trades = []; this.price = price; this.closedProfit = 0; this.lastError = ''
  }
  snapshot() {
    return JSON.parse(JSON.stringify({pendingOrders:this.pendingOrders,position:this.position,entries:this.entries,entryLedger:this.entryLedger,funding:this.funding,trades:this.trades,price:this.price,initialBalance:this.initialBalance,costs:this.costs,margin:this.margin,pointValue:this.pointValue,history:this.history})) as {
      pendingOrders:ReplayOrder[];position?:ReplayPosition;entries:ReplayEntry[];entryLedger:ReplayEntry[];funding:FundingPayment[];trades:ReplayTrade[];price:number;initialBalance:number;costs:ExecutionCosts;margin:MarginSettings;pointValue?:number;history?:ReplayAccount['history']
    }
  }
  restore(state: { pending?: ReplayOrder; pendingOrders?: ReplayOrder[]; position?: ReplayPosition; entries?: ReplayEntry[]; entryLedger?: ReplayEntry[]; funding?: FundingPayment[]; trades: ReplayTrade[]; price: number; initialBalance?:number;costs?:ExecutionCosts;margin?:MarginSettings;pointValue?:number;history?:ReplayAccount['history'] }) {
    this.pointValue=state.pointValue??1
    this.draft = undefined; this.pendingOrders = state.pendingOrders ?? (state.pending ? [state.pending] : []); this.position = state.position
    this.trades = state.trades; this.price = state.price; this.closedProfit = state.trades.reduce((sum, trade) => sum + trade.profit, 0)
    this.history = state.history ?? {profit:0,fees:0,funding:0,costs:{spread:0,slippage:0,impact:0}}
    this.closedProfit += this.history.profit
    this.entries = state.entries ?? []
    this.entryLedger = state.entryLedger ?? [...this.entries]; this.funding = state.funding ?? []
    if(state.initialBalance!==undefined)this.initialBalance=state.initialBalance
    // A legacy active book keeps its zero-cost execution rules through its
    // final exit. New books receive the current settings from their owner.
    this.costs = { ...(state.costs??(this.position ? this.position.costs ?? zeroCosts() : this.pending ? this.pending.costs ?? zeroCosts() : this.costs)) }
    this.margin={...(state.margin??this.position?.margin??this.pending?.margin??cashMargin())}
    for (const order of this.pendingOrders) order.id ??= this.nextId()
    this.sequence = Math.max(0, ...[this.position, ...this.pendingOrders].flatMap(order => order?.exits ?? []).map(exit => Number(exit.target.slice(5))))
  }
  private nextId() { return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${++this.orderSequence}` }
  private fail(reason: string) { this.lastError = reason; return false }
  private affordable(cost: number, credit = 0) { return Number.isFinite(cost)&&Number.isFinite(credit)&&cost>=0&&cost <= this.available + credit + Math.max(1, cost) * 1e-9 }
  private orderCost(order: ReplayOrder, reference: number) { return openingCost(reference,order.side,order.quantity,order.costs,order.margin?.leverage??1,order.margin?.mode==='cross',order.feeRate??0,order.kind==='limit',this.pointValue) }
  private reservation(order:ReplayOrder,price=order.price){return this.orderCost(order,order.kind==='market'?this.price:executionReference(price,order.side,order.costs))}
  /** Funding uses the exchange's settlement mark and actual exposure at that instant. */
  applyFunding(rate: FundingRate) {
    if (![rate.time, rate.rate, rate.markPrice].every(Number.isFinite) || rate.time < 0 || rate.markPrice <= 0) throw new Error('Invalid funding settlement')
    const books = new Map<string, { quantity: number; side: Side }>()
    for (const entry of this.entryLedger) if (entry.fundingEnabled && entry.bookId && (entry.fundingSince ?? entry.time) < rate.time) {
      const book = books.get(entry.bookId) ?? { quantity: 0, side: entry.side }
      book.quantity += entry.quantity; books.set(entry.bookId, book)
    }
    for (const trade of this.trades) if (trade.bookId && trade.exitedAt <= rate.time) {
      const book = books.get(trade.bookId); if (book) book.quantity -= trade.quantity
    }
    for (const [bookId, book] of books) {
      const id = bookId + ':' + rate.time
      if (book.quantity <= 1e-12 || this.funding.some(row => row.id === id)) continue
      const payment: FundingPayment = { ...rate, id, bookId, ...book, payment: book.quantity * rate.markPrice * rate.rate * book.side * this.pointValue }
      this.funding.push(payment)
      if(this.position?.margin?.mode==='isolated'&&this.position.bookId===bookId)this.position.margin.funding+=payment.payment*retainedFundingShare(book.quantity,rate.time,this.entryLedger,this.trades,bookId)
      this.onChange?.({ type: 'funding', time: rate.time, funding: payment })
    }
  }
  private reached(order: ReplayOrder, price: number) {
    if(order.costs?.mode==='book'){
      const quote=this.executableQuote(order.side,price,order.costs)
      return Number.isFinite(quote)&&(order.kind==='market'||(quote-order.price)*order.side*(order.kind==='stop'?-1:1)<=0)
    }
    return orderReached(order.kind,order.side,order.price,price,order.costs)
  }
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
    if (this.reached(order, this.price)) return this.close(time, 'manual', this.price, quantity,false,kind==='limit')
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
      if(order.exits.some(exit=>!this.validExit(exit.kind,exit.price,order.price,order.side)||!this.validQuantity(exit.quantity,order.quantity)))return this.fail('paperInvalidProtection')
      if(order.kind!=='market'&&!this.affordable(this.reservation(order))){this.draft=undefined;this.onChange?.({type:'rejected',time,order,reason:'paperInsufficientFunds'});return this.fail('paperInsufficientFunds')}
      if(!this.position&&!this.pending)this.entries=[]
      order.bookId=this.position?.bookId??this.pending?.bookId??order.id;order.createdAt=time
      this.pendingOrders.push(order);this.draft=undefined;this.onChange?.({type:'placed',time,order:{...order,exits:order.exits.map(exit=>({...exit}))}})
      if(this.reached(order,this.price)&&!this.enter(order,this.price,time)){
        if(order.kind==='limit'&&this.pendingOrders.includes(order)){this.lastError='';return true}
        if(this.pendingOrders.includes(order)){this.pendingOrders=this.pendingOrders.filter(item=>item!==order);this.onChange?.({type:'rejected',time,order,reason:this.lastError})}
        return false
      }
      if(this.position)this.consumeBook(time)
      return true
    }
    if (order.kind === 'market') order.price = this.price
    order.feeRate = order.kind === 'limit' && !this.reached(order, this.price) ? order.costs?.maker ?? 0 : order.costs?.taker ?? 0
    if (order.exits.some(exit => !this.validExit(exit.kind, exit.price, order.price, order.side) ||
        !this.validQuantity(exit.quantity, order.quantity))) return this.fail('paperInvalidProtection')
    const ready=this.reached(order,this.price),failure=ready?this.entryFailure(order,this.price):!this.affordable(this.reservation(order))?'paperInsufficientFunds':undefined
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
      const feeRate = order.kind === 'limit' && !this.reached({ ...order, price }, this.price) ? order.costs?.maker ?? 0 : order.costs?.taker ?? 0
      const ready=this.reached({...order,price},this.price)
      const failure=ready?this.entryFailure({...order,price,feeRate},this.price,credit):!this.affordable(this.reservation({...order,feeRate},price),credit)?'paperInsufficientFunds':undefined
      if(failure)return this.fail(failure)
      order.feeRate = feeRate
      order.price = price; order.createdAt = time
      if (this.pendingOrders.includes(order) && this.reached(order, this.price)) this.enter(order, this.price, time)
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
  close(time: number, reason: ReplayTrade['reason'] = 'manual', reference = this.price, quantity = this.position?.quantity ?? 0, maker = false,limit=maker) {
    const p = this.position
    if (!p || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(reference) || reference <= 0) return false
    quantity = Math.min(quantity, p.quantity)
    const estimate=this.estimateClose(quantity,reference,limit,maker)
    if(!estimate)return this.fail(p.costs?.mode==='book'?Number.isFinite(this.executableQuote(-p.side as Side))?'paperBookNoLiquidity':'paperBookUnavailable':'paperInvalidCosts')
    quantity=estimate.quantity
    if(!validExecutionFill(estimate.fill,quantity,-p.side as Side,estimate.fill.price,this.pointValue)||!Number.isFinite(estimate.profit))return this.fail('paperInvalidCosts')
    if(estimate.plan&&!this.liquidity!.commit(estimate.plan))return this.fail('paperBookUnavailable')
    const {fill,fee:exitFee,grossProfit,profit}=estimate,price=fill.price
    const entryFee = (p.entryFee ?? 0) * quantity / p.quantity
    this.trades.push({ side: p.side, quantity, entry: p.price, exit: price,
      enteredAt: p.enteredAt, exitedAt: time, profit, grossProfit, entryFee, exitFee, bookId: p.bookId, reason,
      ...(p.entryExecution?{entryExecution:executionShare(p.entryExecution,quantity/p.quantity)}:{}),...(hasPriceCosts(p.costs)?{exitExecution:fill}:{}) })
    this.closedProfit += profit; p.entryFee = Math.max(0, (p.entryFee ?? 0) - entryFee)
    const remaining = Number((p.quantity - quantity).toPrecision(12))
    const cancelled = remaining <= p.quantity * 1e-12 ? [...this.pendingOrders] : []
    if (remaining <= p.quantity * 1e-12) { this.position = undefined; this.pendingOrders = []; this.draft = undefined }
    else {
      if(p.margin){p.margin.collateral*=remaining/p.quantity;p.margin.funding*=remaining/p.quantity}
      if(p.entryExecution)p.entryExecution=executionShare(p.entryExecution,remaining/p.quantity)
      p.quantity = remaining
      for (const exit of p.exits) if (exit.quantity !== undefined) exit.quantity = Math.min(exit.quantity, remaining)
    }
    this.lastError='';this.onChange?.({ type: 'closed', time,...(estimate.remaining>quantity*1e-12?{reason:'paperBookPartialClose'}:{}) })
    for (const order of cancelled) this.onChange?.({ type: 'cancelled', time, order, reason: 'paperPendingCancelledOnClose' })
    return true
  }
  private marginAt(price:number){
    const p=this.position,m=p?.margin
    if(!p||!m)return
    const portfolio=m.mode==='cross'?this.crossPortfolio:undefined
    const equity=portfolio?portfolio.equity+(price-this.price)*p.side*p.quantity*this.pointValue:m.collateral-m.funding+(price-p.price)*p.side*p.quantity*this.pointValue
    const required=portfolio?portfolio.maintenance-this.positionRequirement(this.price)+this.positionRequirement(price):this.positionRequirement(price)
    return {equity,required}
  }
  /** Size impact makes closing liquidity nonlinear. Probe both observed extremes. */
  private marginTrigger(from:number,to:number){
    const start=this.marginAt(from),end=this.marginAt(to)
    if(!start||!end)return
    if(start.equity<=start.required+Math.max(1,Math.abs(start.required))*1e-10)return from
    if(end.equity>end.required+Math.max(1,Math.abs(end.required))*1e-10)return
    let safe=from,unsafe=to
    for(let i=0;i<80;i++){
      const mid=(safe+unsafe)/2,at=this.marginAt(mid)!
      if(at.equity>at.required)safe=mid;else unsafe=mid
    }
    return unsafe
  }
  private settleMargin(price:number,time:number){
    const p=this.position,m=p?.margin,at=this.marginAt(price)
    if(!p||!m||!at||at.equity>at.required+Math.max(1,Math.abs(at.required))*1e-10)return false
    if(m.mode==='cross'&&this.onMarginCall){this.onMarginCall(time);return !this.position}
    this.close(time,'liquidation',price);return true
  }
  checkMargin(time:number){return this.settleMargin(this.price,time)}
  /** A live update only reveals this quote, never the earlier wick of its candle. */
  quote(price: number, time: number) {
    if (!Number.isFinite(price) || price <= 0) return
    this.consume({ time, closeTime: time, open: price, high: price, low: price, close: price, volume: 0, closed: false })
  }
  consume(bar: ChartBar) {
    if(this.costs.mode==='book'){this.price=bar.close;this.consumeBook(bar.closeTime);return}
    this.price = bar.open
    this.settleMargin(bar.open,bar.closeTime)
    // An opening gap is observed before the rest of the candle. Settle any
    // existing protection there before a later scale-in can reopen exposure.
    const opening = this.position
    if (opening) for (const exit of [...opening.exits].sort((a, b) => a.kind !== b.kind ? (a.kind === 'sl' ? -1 : 1) :
      (a.price - b.price) * opening.side * (a.kind === 'sl' ? -1 : 1))) {
      if (!this.position) break
      if (exit.since > bar.time) continue
      const upwards = (opening.side === 1) !== (exit.kind === 'sl')
      const quoted=executionQuote(bar.open,-opening.side as Side,opening.costs)
      if (upwards ? quoted < exit.price : quoted > exit.price) continue
      opening.exits = opening.exits.filter(item => item.target !== exit.target)
      this.close(bar.closeTime, exit.kind, bar.open, exit.quantity ?? opening.quantity, exit.kind === 'tp')
    }
    let enteredHere = false
    let enteredWithFullMinute = false
    let enteredAtOpen = false
    let riskFrom=bar.open
    for (const pending of [...this.pendingOrders]) {
      if(!this.pendingOrders.includes(pending))continue
      // A newly changed order cannot use earlier, unseen parts of this minute.
      const full = pending.createdAt <= bar.time
      const upwards = (pending.side === 1) === (pending.kind === 'stop')
      const touched = this.reached(pending, full ? (upwards ? bar.high : bar.low) : bar.close)
      if (touched) {
        const atOpen = full && this.reached(pending, bar.open)
        const price = full ? (atOpen ? bar.open : executionReference(pending.price,pending.side,pending.costs)) : bar.close
        this.price=price
        if (!this.enter(pending, price, bar.closeTime, bar.closed ? bar.closeTime - 1 : bar.closeTime)) continue
        riskFrom=price
        this.onChange?.({ type: 'filled', time: bar.closeTime, order: pending })
        enteredAtOpen = enteredHere ? enteredAtOpen && atOpen : atOpen
        enteredHere = true
        enteredWithFullMinute ||= full
      }
    }
    this.price=bar.close
    const p = this.position
    if (!p) return
    const risks=()=>{
      const current=this.position,full=enteredWithFullMinute||!enteredHere
      if(!current?.margin)return {}
      return {adverse:this.marginTrigger(riskFrom,full?(current.side===1?bar.low:bar.high):bar.close),
        favorable:full?this.marginTrigger(riskFrom,current.side===1?bar.high:bar.low):undefined}
    }
    const liquidate=(price:number|undefined)=>price!==undefined&&this.settleMargin(price,bar.closeTime)
    // Same-minute ambiguity: stops first, then targets; within each side, nearest level first.
    const exits = [...p.exits].sort((a, b) => a.kind !== b.kind ? (a.kind === 'sl' ? -1 : 1) :
      (a.price - b.price) * p.side * (a.kind === 'sl' ? -1 : 1))
    for (const exit of exits) {
      if (!this.position) break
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
      this.close(bar.closeTime, exit.kind, price, exit.quantity ?? p.quantity, exit.kind === 'tp')
      riskFrom=price
    }
    if(this.position){const risk=risks();if(!liquidate(risk.adverse??risk.favorable))this.settleMargin(bar.close,bar.closeTime)}
  }
  private consumeBook(time:number){
    if(!Number.isFinite(this.executableQuote(1))||!Number.isFinite(this.executableQuote(-1)))return
    const at=this.marginAt(this.price)
    if(at&&at.equity<=at.required+Math.max(1,Math.abs(at.required))*1e-10){this.cancelAll(time);this.settleMargin(this.price,time);return}
    const exits=()=>{
      const position=this.position
      if(!position)return
      for(const exit of [...position.exits].sort((a,b)=>a.kind===b.kind?(a.price-b.price)*position.side*(a.kind==='sl'?-1:1):a.kind==='sl'?-1:1)){
        if(this.position!==position||!position.exits.includes(exit)||exit.since>time)continue
        const quote=this.executableQuote(-position.side as Side,this.price,position.costs),upwards=(position.side===1)!==(exit.kind==='sl')
        if(!exit.triggered&&(upwards?quote<exit.price:quote>exit.price))continue
        if(exit.kind==='sl'&&!exit.triggered){exit.triggered=true;this.onChange?.({type:'protection',time})}
        const before=position.quantity,requested=exit.quantity
        if(!this.close(time,exit.kind,exit.kind==='tp'?exit.price:this.price,requested??before,false,exit.kind==='tp'))continue
        const filled=before-(this.position===position?position.quantity:0)
        if(this.position===position){
          if(requested!==undefined){exit.quantity=Math.min(position.quantity,Math.max(0,requested-filled));if(exit.quantity<=before*1e-12)position.exits=position.exits.filter(item=>item!==exit)}
          this.onChange?.({type:'protection',time})
        }
      }
    }
    exits()
    if(this.position?.exits.some(exit=>exit.kind==='sl'&&exit.triggered&&exit.quantity===undefined)){this.cancelAll(time);return}
    for(const order of [...this.pendingOrders])if(this.pendingOrders.includes(order)&&this.reached(order,this.price)){
      if(!this.enter(order,this.price,time)&&order.kind!=='limit'&&this.pendingOrders.includes(order)){
        this.pendingOrders=this.pendingOrders.filter(item=>item!==order);this.onChange?.({type:'cancelled',time,order,reason:this.lastError})
      }
    }
    exits()
    if(this.position?.exits.some(exit=>exit.kind==='sl'&&exit.triggered&&exit.quantity===undefined))this.cancelAll(time)
    if(this.position)this.settleMargin(this.price,time)
  }
}
