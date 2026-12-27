import { zeroCosts, validExecutionFill, hasPriceCosts, executionFill, executionQuote, executionReference, executionShare, openingCost, closingCost, type ExecutionCosts, type ExecutionLiquidity, type FundingPayment, type FundingRate } from '../paper/execution'
import { cashMargin, retainedFundingShare, type MarginSettings } from '../paper/margin'
import { type Side, type ReplayOrder, type ReplayEntry, type ReplayPosition, type ReplayTrade, type AccountChange } from './replayOrders'

/** Balances, reserves, funding and settlement for one net position. */
export class ReplayLedger {
  onChange?: (change: AccountChange) => void
  availableFunds?: () => number
  marginPortfolio?:()=>{equity:number;maintenance:number}
  onMarginCall?:(time:number)=>void
  canMatchEntry?:()=>boolean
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
  protected sequence = 0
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
  protected get crossPortfolio(){return this.marginPortfolio?.()??{equity:this.equity,maintenance:this.positionRequirement(this.price)}}
  get maintenanceMargin(){const p=this.position;return p?.margin?p.quantity*this.price*this.pointValue*p.margin.maintenance:0}
  protected closingCosts(side:Side,quantity:number,reference:number,costs?:ExecutionCosts){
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
  protected positionRequirement(price:number){const p=this.position;return p?.margin?p.quantity*price*this.pointValue*p.margin.maintenance+this.closingCosts(p.side,p.quantity,price,p.costs):0}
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
      pendingOrders:ReplayOrder[];position?:ReplayPosition;entries:ReplayEntry[];entryLedger:ReplayEntry[];funding:FundingPayment[];trades:ReplayTrade[];price:number;initialBalance:number;costs:ExecutionCosts;margin:MarginSettings;pointValue?:number;history?:ReplayLedger['history']
    }
  }
  restore(state: { pending?: ReplayOrder; pendingOrders?: ReplayOrder[]; position?: ReplayPosition; entries?: ReplayEntry[]; entryLedger?: ReplayEntry[]; funding?: FundingPayment[]; trades: ReplayTrade[]; price: number; initialBalance?:number;costs?:ExecutionCosts;margin?:MarginSettings;pointValue?:number;history?:ReplayLedger['history'] }) {
    this.pointValue=state.pointValue??1
    this.draft = undefined; this.pendingOrders = state.pendingOrders ?? (state.pending ? [state.pending] : []); this.position = state.position
    this.trades = state.trades; this.price = state.price; this.closedProfit = state.trades.reduce((sum, trade) => sum + trade.profit, 0)
    this.history = state.history ?? {profit:0,fees:0,funding:0,costs:{spread:0,slippage:0,impact:0}}
    this.closedProfit += this.history.profit
    this.entries = state.entries ?? []
    this.entryLedger = state.entryLedger ?? [...this.entries]; this.funding = state.funding ?? []
    // Older journals persisted the settlement but left the position snapshot
    // unchanged. Rebuild only this book's retained share, including scale-outs.
    const book = this.position?.bookId
    if (book && this.position?.margin?.mode === 'isolated') {
      const payments = this.funding.filter(row => row.bookId === book)
      if (payments.length) this.position.margin.funding = payments.reduce((sum, row) =>
        sum + row.payment * retainedFundingShare(row.quantity, row.time, this.entryLedger, this.trades, book), 0)
    }
    if(state.initialBalance!==undefined)this.initialBalance=state.initialBalance
    // A legacy active book keeps its zero-cost execution rules through its
    // final exit. New books receive the current settings from their owner.
    this.costs = { ...(state.costs??(this.position ? this.position.costs ?? zeroCosts() : this.pending ? this.pending.costs ?? zeroCosts() : this.costs)) }
    this.margin={...(state.margin??this.position?.margin??this.pending?.margin??cashMargin())}
    for (const order of this.pendingOrders) order.id ??= this.nextId()
    this.sequence = Math.max(0, ...[this.position, ...this.pendingOrders].flatMap(order => order?.exits ?? []).map(exit => Number(exit.target.slice(5))))
  }
  protected nextId() { return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${++this.orderSequence}` }
  protected fail(reason: string) { this.lastError = reason; return false }
  protected affordable(cost: number, credit = 0) { return Number.isFinite(cost)&&Number.isFinite(credit)&&cost>=0&&cost <= this.available + credit + Math.max(1, cost) * 1e-9 }
  protected orderCost(order: ReplayOrder, reference: number) { return openingCost(reference,order.side,order.quantity,order.costs,order.margin?.leverage??1,order.margin?.mode==='cross',order.feeRate??0,order.kind==='limit',this.pointValue) }
  protected reservation(order:ReplayOrder,price=order.price){return this.orderCost(order,order.kind==='market'?this.price:executionReference(price,order.side,order.costs))}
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
  marginAt(price:number){
    const p=this.position,m=p?.margin
    if(!p||!m)return
    const portfolio=m.mode==='cross'?this.crossPortfolio:undefined
    const equity=portfolio?portfolio.equity+(price-this.price)*p.side*p.quantity*this.pointValue:m.collateral-m.funding+(price-p.price)*p.side*p.quantity*this.pointValue
    const required=portfolio?portfolio.maintenance-this.positionRequirement(this.price)+this.positionRequirement(price):this.positionRequirement(price)
    return {equity,required}
  }
  /** Size impact makes closing liquidity nonlinear. Probe both observed extremes. */
  marginTrigger(from:number,to:number){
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
  settleMargin(price:number,time:number){
    const p=this.position,m=p?.margin,at=this.marginAt(price)
    if(!p||!m||!at||at.equity>at.required+Math.max(1,Math.abs(at.required))*1e-10)return false
    if(m.mode==='cross'&&this.onMarginCall){this.onMarginCall(time);return !this.position}
    this.close(time,'liquidation',price);return true
  }
  checkMargin(time:number){return this.settleMargin(this.price,time)}
}
