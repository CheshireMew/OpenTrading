import type { ChartSymbol } from './api'
import type { ReplayAccount } from './replayModel'
import {closingCost} from './executionCosts'

export const PAPER_CAPITAL_KEY = 'opentrading:paper-capital'
export const DEFAULT_PAPER_CAPITAL = 100_000
export const capitalUnit = (symbol?: ChartSymbol) => symbol?.metadata?.quote_unit === 'points'
  ? 'points:' + symbol.id : String(symbol?.currency ?? '').toUpperCase()

export function readPaperCapital(): Record<string, number> {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(PAPER_CAPITAL_KEY) ?? '{}')
    const balances = Object.fromEntries(Object.entries(value ?? {}).filter(([, amount]) => typeof amount === 'number' && Number.isFinite(amount) && amount > 0)) as Record<string, number>
    // Older gold accounts used the price unit as their cash denomination.
    // A saved USDT balance wins; never add a second initial deposit on merge.
    if (balances.USDT === undefined && balances['USDT/oz'] !== undefined) balances.USDT = balances['USDT/oz']
    delete balances['USDT/oz']
    return balances
  } catch { return {} }
}

export function writePaperCapital(value: Record<string, number>) {
  if (typeof window !== 'undefined') globalThis.localStorage.setItem(PAPER_CAPITAL_KEY, JSON.stringify(value))
}

export function paperCapital(accounts: Iterable<Pick<ReplayAccount, 'realized' | 'unrealized' | 'used' | 'reserved'> & Partial<Pick<ReplayAccount,'position'|'pendingOrders'>>>, initial: number,cross=false) {
  let realized = 0, unrealized = 0, used = 0, reserved = 0, hasPosition=false,hasCross=cross,crossProfit=0
  for (const account of accounts) {
    realized += account.realized; unrealized += account.unrealized; used += account.used; reserved += account.reserved
    hasPosition ||= !!account.position
    hasCross ||= account.position?.margin?.mode==='cross'||!!account.pendingOrders?.some(order=>order.margin?.mode==='cross')
    if(account.position?.margin?.mode!=='isolated')crossProfit+=account.unrealized
  }
  const balance = initial + realized
  return { initial, balance, equity: balance + unrealized, available: balance+(hasCross?crossProfit:0) - used - reserved, used, reserved, realized, unrealized,
    canConfigure: !hasPosition && used === 0 && reserved === 0 }
}

/** Cross collateral excludes isolated books and their unrealized profit. */
export function crossMarginPortfolio(accounts:Iterable<Pick<ReplayAccount,'realized'|'unrealized'|'used'|'position'|'price'> & Partial<Pick<ReplayAccount,'pointValue'>>>,initial:number){
  let equity=initial,maintenance=0
  for(const account of accounts){
    equity+=account.realized
    const p=account.position
    if(p?.margin?.mode==='isolated')equity-=account.used
    else{
      equity+=account.unrealized
      if(p)maintenance+=closingCost(p.side,p.quantity,account.price,p.costs,account.pointValue??1)+(p.margin?.mode==='cross'?p.quantity*account.price*(account.pointValue??1)*p.margin.maintenance:0)
    }
  }
  return {equity,maintenance}
}
