import { type ExecutionFill, type ExecutionCosts, type FundingPayment } from '../paper/execution'
import { type MarginSettings, type PositionMargin } from '../paper/margin'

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
