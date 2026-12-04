import type { ChartSymbol } from './api'

export type ExecutionCosts = { maker: number; taker: number; funding: boolean; spread?:number; slippage?:number; impactDepth?:number; mode?:'book' }
/** Price costs are already included in the fill, never deducted again as fees. */
export type BookFillEvidence={symbol:string;sequence:string;observedAt:number;bid:number;ask:number;levels:{price:number;quantity:number;available:number}[]}
export type ExecutionFill={referencePrice:number;price:number;spreadCost:number;slippageCost:number;impactCost:number;book?:BookFillEvidence}
export type LiquidityPlan={quantity:number;execution:ExecutionFill}
export type ExecutionLiquidity={quote:(side:1|-1)=>number|undefined;plan:(side:1|-1,quantity:number,limit?:number)=>LiquidityPlan|undefined;commit:(plan:LiquidityPlan)=>boolean}
type Side=1|-1
type Kind='market'|'limit'|'stop'
export type FundingRate = { time: number; rate: number; markPrice: number }
export type FundingPayment = FundingRate & { id: string; bookId: string; side: 1 | -1; quantity: number; payment: number }
export const PAPER_COSTS_KEY = 'opentrading:paper-costs'
export const zeroCosts = (): ExecutionCosts => ({ maker: 0, taker: 0, funding: false })
export const fundingMarket = (symbol?: ChartSymbol) => symbol?.id.startsWith('binance:usdm:') === true
export const bookMarket = (symbol?:ChartSymbol) => symbol?.exchange==='binance'&&['spot','usdm'].includes(symbol.market)
export function validCosts(value: unknown): value is ExecutionCosts {
  const v = value as ExecutionCosts | undefined
  return !!v && [v.maker, v.taker].every(rate => Number.isFinite(rate) && rate >= 0 && rate <= 0.1) && typeof v.funding === 'boolean'
    && [v.spread,v.slippage].every(rate=>rate===undefined||Number.isFinite(rate)&&rate>=0&&rate<=0.1)
    && (v.impactDepth===undefined||Number.isFinite(v.impactDepth)&&v.impactDepth>=0)
    && (v.mode===undefined||v.mode==='book'&&!v.spread&&!v.slippage&&!v.impactDepth)
}
export const hasPriceCosts=(costs?:ExecutionCosts)=>!!(costs?.mode==='book'||costs?.spread||costs?.slippage||costs?.impactDepth)
export const executionQuote=(reference:number,side:Side,costs?:ExecutionCosts)=>reference*(1+side*(costs?.spread??0)/2)
export const executionReference=(quote:number,side:Side,costs?:ExecutionCosts)=>quote/(1+side*(costs?.spread??0)/2)
export const orderReached=(kind:Kind,side:Side,price:number,reference:number,costs?:ExecutionCosts)=>kind==='market'||(executionQuote(reference,side,costs)-price)*side*(kind==='stop'?-1:1)<=0

/** Symmetric configured spread, adverse market slippage, and bounded size impact.
 * At impactDepth quote units, impact is 1%; the full curve is N/(99D+N).
 * Passive/marketable limits use only their executable bid/ask, preserving the limit. */
export function executionFill(reference:number,side:Side,quantity:number,costs?:ExecutionCosts,limit=false,pointValue=1):ExecutionFill{
  const quote=executionQuote(reference,side,costs),slipped=limit?quote:quote*(1+side*(costs?.slippage??0))
  const retained=!limit&&costs?.impactDepth?1/(1+reference*quantity*pointValue/costs.impactDepth/99):1
  const price=slipped*(side===1?2-retained:retained)
  return {referencePrice:reference,price,spreadCost:Math.abs(quote-reference)*quantity*pointValue,slippageCost:Math.abs(slipped-quote)*quantity*pointValue,impactCost:Math.abs(price-slipped)*quantity*pointValue}
}
export function closingCost(side:Side,quantity:number,reference:number,costs?:ExecutionCosts,pointValue=1){
  const fill=executionFill(reference,-side as Side,quantity,costs,false,pointValue)
  return fill.spreadCost+fill.slippageCost+fill.impactCost+fill.price*quantity*pointValue*(costs?.taker??0)
}
export function openingCost(reference:number,side:Side,quantity:number,costs:ExecutionCosts|undefined,leverage:number,cross:boolean,feeRate:number,limit=false,pointValue=1){
  const fill=executionFill(reference,side,quantity,costs,limit,pointValue)
  return openingFillCost(reference,fill.price,side,quantity,leverage,cross,feeRate,pointValue)
}
export function openingFillCost(reference:number,price:number,side:Side,quantity:number,leverage:number,cross:boolean,feeRate:number,pointValue=1){
  const principal=cross?reference*quantity/leverage+Math.max(0,(price-reference)*side)*quantity:Math.max(reference,price)*quantity/leverage
  return (principal+price*quantity*feeRate)*pointValue
}
export function orderReference(kind:Kind,side:Side,price:number,current:number,costs?:ExecutionCosts){
  return orderReached(kind,side,price,current,costs)?current:executionReference(price,side,costs)
}
export function executionShare(fill:ExecutionFill,share:number):ExecutionFill{
  return {...fill,spreadCost:fill.spreadCost*share,slippageCost:fill.slippageCost*share,impactCost:fill.impactCost*share,...(fill.book?{book:{...fill.book,levels:fill.book.levels.map(level=>({...level,quantity:level.quantity*share}))}}:{})}
}
export function validExecutionFill(value:unknown,quantity:number,side:Side,price:number,pointValue=1){
  if(value===undefined)return true
  const fill=value as ExecutionFill
  if(!fill||![fill.referencePrice,fill.price].every(n=>Number.isFinite(n)&&n>0)||![fill.spreadCost,fill.slippageCost,fill.impactCost].every(n=>Number.isFinite(n)&&n>=0))return false
  const total=fill.spreadCost+fill.slippageCost+fill.impactCost,expected=(price-fill.referencePrice)*side*quantity*pointValue
  if(fill.book){
    const book=fill.book,levels=book.levels,near=(a:number,b:number)=>Number.isFinite(a)&&Math.abs(a-b)<=Math.max(1,Math.abs(a),Math.abs(b))*1e-8
    if(typeof book.symbol!=='string'||!book.symbol||!/^\d{1,30}$/.test(book.sequence)||!Number.isFinite(book.observedAt)||![book.bid,book.ask].every(n=>Number.isFinite(n)&&n>0)||book.bid>=book.ask||!near(fill.referencePrice,(book.bid+book.ask)/2)
      ||!Array.isArray(levels)||!levels.length||levels.length>20||levels.some((level,index)=>![level.price,level.quantity,level.available].every(n=>Number.isFinite(n)&&n>0)||level.quantity>level.available+1e-10||(level.price-(side===1?book.ask:book.bid))*side<-1e-10||index>0&&(level.price-levels[index-1]!.price)*side<=0)
      ||!near(levels.reduce((sum,level)=>sum+level.quantity,0),quantity)||!near(levels.reduce((sum,level)=>sum+level.price*level.quantity,0)/quantity,price))return false
  }
  return Number.isFinite(total)&&Number.isFinite(expected)&&Math.abs(fill.price-price)<=Math.max(1,price)*1e-10&&Math.abs(total-expected)<=Math.max(1,total,Math.abs(expected))*1e-8
}
export function readCosts(symbol?: ChartSymbol): ExecutionCosts {
  if (!symbol) return zeroCosts()
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(PAPER_COSTS_KEY) ?? '{}')[symbol.id]
    if (validCosts(stored)&&(!stored.mode||bookMarket(symbol))) return { ...stored, funding: fundingMarket(symbol) && stored.funding }
  } catch { /* Use visible, editable simulation defaults. */ }
  if (fundingMarket(symbol)) return { maker: 0.0002, taker: 0.0005, funding: true }
  return symbol.market === 'spot' ? { maker: 0.001, taker: 0.001, funding: false } : zeroCosts()
}
export function writeCosts(symbol: ChartSymbol, value: ExecutionCosts) {
  if (!validCosts(value) || value.funding && !fundingMarket(symbol)||value.mode==='book'&&!bookMarket(symbol)) throw new Error('Invalid execution costs')
  let stored: Record<string, ExecutionCosts> = {}
  try { stored = JSON.parse(globalThis.localStorage.getItem(PAPER_COSTS_KEY) ?? '{}') } catch { /* Replace malformed settings only. */ }
  globalThis.localStorage.setItem(PAPER_COSTS_KEY, JSON.stringify({ ...stored, [symbol.id]: value }))
}
