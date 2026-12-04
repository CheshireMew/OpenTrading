import type { ChartSymbol } from './api'
import type { AccountChange, ReplayEntry, ReplayOrder, ReplayPosition, ReplayTrade } from './replayModel'
import { validCosts,validExecutionFill, type FundingPayment } from './executionCosts'
import {validMargin} from './paperMargin'

export const PAPER_TRADES_STORE = 'paper-trades'
export type PaperMode = 'paper' | 'replay'
export type PaperState = 'pending' | 'open' | 'closed' | 'cancelled' | 'interrupted' | 'rejected'
export type PaperContext = { mode: PaperMode; sessionId: string; symbol: ChartSymbol; timeframe: string }
export type PaperEvent = {
  type: AccountChange['type'] | 'interrupted' | 'resumed'; time: number; recordedAt: number
  order?: ReplayOrder | ReplayPosition; fills: ReplayTrade[]
  reason?: string
  funding?: FundingPayment
}
export type PaperRecord = PaperContext & {
  id: string; revision: number; createdAt: number; updatedAt: number; state: PaperState
  placed: ReplayOrder; pending?: ReplayOrder; position?: ReplayPosition
  pendingOrders?: ReplayOrder[]; entries?: ReplayEntry[]; initialBalance?: number
  funding?: FundingPayment[]
  pointValue?: number
  fills: ReplayTrade[]; events: PaperEvent[]; lastPrice: number; note: string; noteUpdatedAt: number
}
export const paperCopy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
export const recordProfit = (record: PaperRecord) => record.fills.reduce((sum, fill) => sum + fill.profit, 0)
  - (record.position?.entryFee ?? 0) - (record.funding ?? []).reduce((sum, row) => sum + row.payment, 0)
export const paperUnit = (record: PaperRecord) => record.symbol.metadata?.quote_unit === 'points' ? 'points:' + record.symbol.id : record.symbol.currency
/** Older journals had one entry only. Derive that fill without rewriting stored history. */
export function recordEntries(record: PaperRecord): ReplayEntry[] {
  if (record.entries) return record.entries
  const quantity = (record.position?.quantity ?? 0) + record.fills.reduce((sum, fill) => sum + fill.quantity, 0)
  return quantity > 0 ? [{ orderId: record.placed.id ?? 'legacy:' + record.id, side: record.placed.side, kind: record.placed.kind,
    price: record.position?.price ?? record.fills[0]!.entry, quantity, time: record.position?.enteredAt ?? record.fills[0]!.enteredAt }] : []
}
export const recordQuantity = (record: PaperRecord) => recordEntries(record).reduce((sum, entry) => sum + entry.quantity, 0)
  || (record.pendingOrders ?? (record.pending ? [record.pending] : [])).reduce((sum, order) => sum + order.quantity, 0) || record.placed.quantity

/** Partial exits belong to one entry; win rate counts fully closed entries only. */
export function paperSummary(records: PaperRecord[]) {
  const units = new Map<string, { mode: PaperMode; unit: string; realized: number; closed: number; wins: number; losses: number; breakeven: number }>()
  for (const record of records) {
    const unit = paperUnit(record), key = record.mode + ':' + unit
    const row = units.get(key) ?? { mode: record.mode, unit, realized: 0, closed: 0, wins: 0, losses: 0, breakeven: 0 }
    const profit = recordProfit(record)
    row.realized += profit
    if (record.state === 'closed') { row.closed++; if (profit > 0) row.wins++; else if (profit < 0) row.losses++; else row.breakeven++ }
    units.set(key, row)
  }
  return [...units.values()].map(row => ({ ...row, winRate: row.closed ? row.wins / row.closed : null }))
}

export function paperJournalExport(records: PaperRecord[]) {
  return { format: 'opentrading-paper-journal', version: 1, createdAt: Date.now(),
    execution: { fees: 'Per-order simulated maker/taker rates; legacy entries default to zero.', slippage: 'Configured adverse percentage on market and stop fills, excluded from limit fills.',
      book:'Optional live Binance top-20 liquidity, with actual level prices/quantities and taker fees. One snapshot sequence is consumed once; a newer exchange sequence supplies a new visible book. Market/stop entries cancel unfilled quantity; limit remainders and triggered protective stops persist. No queue position or historical book is reconstructed.',
      spread:'Configured total bid/ask percentage around the observed chart quote. Buy at ask, sell at bid. This is a simulation, not a historical order book.',
      impact:'Market/stop fills use size impact N/(99D+N), where N is quote notional and D is configured impactDepth; zero disables it. Impact is 1% at N=D. Price costs are included in fill prices and not deducted again.',
      funding: 'Actual Binance perpetual settlement rates and mark prices, when enabled. Positive payments debit the account.', offlineExecution: false,
      replayIntrabarRule: 'Stops before targets when OHLC order is ambiguous; historical replay is not tick data.',
      timestamps: 'Unix milliseconds; event time is market/replay time, recordedAt is browser wall time.',
      returns: 'Net of price costs, entry/exit fees and funding; scale-ins use weighted average cost. Cash books reserve full notional; isolated books reserve entry notional / leverage; cross initial margin uses current notional / leverage and reservations include opening price losses. Entry fees are charged immediately. Cross equity shares same-currency balances and non-isolated P&L, excluding isolated collateral. Maintenance plus estimated close execution costs and fees determine liquidation. Liquidation cancels additions and uses available fresh quotes; gaps can exceed collateral. Quote currencies have independent balances.' },
    summary: paperSummary(records), records: paperCopy(records) }
}

export function recordPriceCosts(record:PaperRecord){
  const fills=[...recordEntries(record).map(row=>row.execution),...record.fills.map(row=>row.exitExecution)]
  return {spread:fills.reduce((sum,fill)=>sum+(fill?.spreadCost??0),0),slippage:fills.reduce((sum,fill)=>sum+(fill?.slippageCost??0),0),impact:fills.reduce((sum,fill)=>sum+(fill?.impactCost??0),0)}
}

const object = (value: any) => value && typeof value === 'object' && !Array.isArray(value)
const positive = (value: any) => typeof value === 'number' && Number.isFinite(value) && value > 0
const nonNegative = (value: any) => typeof value === 'number' && Number.isFinite(value) && value >= 0
const timestamp = (value: any) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15
function validOrder(value: any, pending: boolean,pointValue=1): boolean {
  return object(value) && [1, -1].includes(value.side) && positive(value.price) && positive(value.quantity)
    && (value.costs === undefined || validCosts(value.costs)) && (value.entryFee === undefined || nonNegative(value.entryFee))
    && validExecutionFill(value.entryExecution,value.quantity,value.side,value.price,pointValue)
    && (value.margin===undefined||validMargin(value.margin)&&(pending||value.margin.mode!=='cash'&&positive(value.margin.collateral)&&Number.isFinite(value.margin.funding)))
    && (value.feeRate === undefined || nonNegative(value.feeRate) && value.feeRate <= 0.1)
    && (value.bookId === undefined || typeof value.bookId === 'string' && !!value.bookId)
    && (pending ? ['market', 'limit', 'stop'].includes(value.kind) && timestamp(value.createdAt)
      && (value.id === undefined || typeof value.id === 'string' && !!value.id) : timestamp(value.enteredAt))
    && Array.isArray(value.exits) && new Set(value.exits.map((exit: any) => exit?.target)).size === value.exits.length
    && value.exits.every((exit: any) => object(exit) && /^exit:[1-9]\d*$/.test(exit.target) && ['tp', 'sl'].includes(exit.kind)
      && positive(exit.price) && timestamp(exit.since) && (exit.quantity === undefined || positive(exit.quantity) && exit.quantity <= value.quantity))
    && value.exits.every((exit:any)=>exit.triggered===undefined||exit.kind==='sl'&&typeof exit.triggered==='boolean')
}
function validFill(fill: any,pointValue=1): boolean {
  return object(fill) && [1, -1].includes(fill.side) && positive(fill.quantity) && positive(fill.entry) && positive(fill.exit)
    && timestamp(fill.enteredAt) && timestamp(fill.exitedAt)
    && ['manual', 'tp', 'sl', 'liquidation'].includes(fill.reason) && Number.isFinite(fill.profit)
    && (fill.bookId === undefined || typeof fill.bookId === 'string' && !!fill.bookId)
    && [fill.entryFee, fill.exitFee].every(fee => fee === undefined || nonNegative(fee))
    && validExecutionFill(fill.entryExecution,fill.quantity,fill.side,fill.entry,pointValue)&&validExecutionFill(fill.exitExecution,fill.quantity,-fill.side as 1|-1,fill.exit,pointValue)
    && (fill.grossProfit === undefined || Number.isFinite(fill.grossProfit) && Math.abs(fill.grossProfit - (fill.exit - fill.entry) * fill.quantity * fill.side * pointValue) <= Math.max(1, Math.abs(fill.grossProfit)) * 1e-9)
    && Math.abs(fill.profit - ((fill.exit - fill.entry) * fill.quantity * fill.side * pointValue - (fill.entryFee ?? 0) - (fill.exitFee ?? 0))) <= Math.max(1, Math.abs(fill.profit)) * 1e-9
}
function validFunding(row: any,pointValue=1): boolean {
  return object(row) && typeof row.bookId === 'string' && !!row.bookId && row.id === row.bookId + ':' + row.time
    && timestamp(row.time) && Number.isFinite(row.rate) && positive(row.markPrice) && positive(row.quantity) && [1, -1].includes(row.side)
    && Number.isFinite(row.payment) && Math.abs(row.payment - row.quantity * row.markPrice * row.rate * row.side * pointValue) <= Math.max(1, Math.abs(row.payment)) * 1e-9
}
export function validatePaperRecords(value: unknown): asserts value is PaperRecord[] {
  if (!Array.isArray(value)) throw new Error('Invalid paper trading records')
  const ids = new Set<string>(), activeSymbols = new Set<string>()
  for (const record of value) {
    const symbol = record?.symbol
    const pointValue=record?.pointValue??1
    if (!object(record) || typeof record.id !== 'string' || !record.id || ids.has(record.id)
      || !Number.isSafeInteger(record.revision) || record.revision < 1 || !['paper', 'replay'].includes(record.mode)
      || typeof record.sessionId !== 'string' || !record.sessionId || typeof record.timeframe !== 'string' || !record.timeframe
      || !object(symbol) || !['id', 'symbol', 'name', 'currency', 'exchange', 'market'].every(key => typeof symbol[key] === 'string')
      || symbol.timezone !== undefined && typeof symbol.timezone !== 'string' || symbol.session !== undefined && typeof symbol.session !== 'string'
      || !symbol.id || !Array.isArray(symbol.timeframes) || !symbol.timeframes.every((tf: unknown) => typeof tf === 'string')
      || !timestamp(record.createdAt) || !timestamp(record.updatedAt) || !positive(record.lastPrice)
      || typeof record.note !== 'string' || !timestamp(record.noteUpdatedAt) || !positive(pointValue) || !validOrder(record.placed, true,pointValue)
      || !['pending', 'open', 'closed', 'cancelled', 'interrupted', 'rejected'].includes(record.state)
      || !Array.isArray(record.fills) || !record.fills.every((fill:any)=>validFill(fill,pointValue))
      || record.pending !== undefined && !validOrder(record.pending, true,pointValue) || record.position !== undefined && !validOrder(record.position, false,pointValue)
      || record.initialBalance !== undefined && !positive(record.initialBalance)
      || record.funding !== undefined && (!Array.isArray(record.funding) || !record.funding.every((row:any)=>validFunding(row,pointValue)) || new Set(record.funding.map((row: FundingPayment) => row.id)).size !== record.funding.length)
      || record.pendingOrders !== undefined && (!Array.isArray(record.pendingOrders) || !record.pendingOrders.every((order: any) => validOrder(order, true,pointValue)))
      || record.entries !== undefined && (!Array.isArray(record.entries) || !record.entries.every((entry: any) => object(entry)
        && typeof entry.orderId === 'string' && !!entry.orderId && [1, -1].includes(entry.side) && ['market', 'limit', 'stop'].includes(entry.kind)
        && positive(entry.price) && positive(entry.quantity) && timestamp(entry.time)
        && (entry.fillId===undefined||typeof entry.fillId==='string'&&!!entry.fillId)
        && (entry.fee === undefined || nonNegative(entry.fee)) && validExecutionFill(entry.execution,entry.quantity,entry.side,entry.price,pointValue) && (entry.bookId === undefined || typeof entry.bookId === 'string' && !!entry.bookId)
        && (entry.fundingEnabled === undefined || typeof entry.fundingEnabled === 'boolean') && (entry.fundingSince === undefined || timestamp(entry.fundingSince))))
      || !Array.isArray(record.events) || !record.events.length || !record.events.every((event: any) => object(event)
        && ['placed', 'filled', 'moved', 'protection', 'cancelled', 'rejected', 'closed', 'interrupted', 'resumed', 'funding'].includes(event.type)
        && timestamp(event.time) && timestamp(event.recordedAt) && Array.isArray(event.fills) && event.fills.every((fill:any)=>validFill(fill,pointValue))
        && (event.reason === undefined || typeof event.reason === 'string')
        && (event.funding === undefined || validFunding(event.funding,pointValue)) && (event.type !== 'funding' || validFunding(event.funding,pointValue))
        && (event.order === undefined || object(event.order) && validOrder(event.order, 'kind' in event.order,pointValue)))) throw new Error('Invalid paper trading records')
    const pending = record.pendingOrders ?? (record.pending ? [record.pending] : [])
    const entered = record.entries ? record.entries.reduce((sum: number, entry: ReplayEntry) => sum + entry.quantity, 0) : record.placed.quantity
    const filled = record.fills.reduce((sum: number, fill: ReplayTrade) => sum + fill.quantity, 0), tolerance = Math.max(entered, record.placed.quantity) * 1e-9
    if (record.fills.some((fill: ReplayTrade) => fill.side !== record.placed.side)
      || record.entries?.some((entry: ReplayEntry) => entry.side !== record.placed.side)
      || pending.some((order: ReplayOrder) => order.side !== record.placed.side)
      || record.position && record.position.side !== record.placed.side
      || pending.length > 0 && !record.pending || !pending.length && record.pending
      || record.pendingOrders && record.pending && JSON.stringify(record.pendingOrders[0]) !== JSON.stringify(record.pending)
      || new Set(pending.map((order: ReplayOrder, index: number) => order.id ?? index)).size !== pending.length
      || record.entries && new Set(record.entries.map((entry: ReplayEntry) => entry.fillId??entry.orderId)).size !== record.entries.length
      || filled > entered + tolerance
      || record.state === 'open' && (!record.position || Math.abs(filled + record.position.quantity - entered) > tolerance)
      || record.state === 'pending' && (!pending.length || record.position || record.fills.length)
      || record.state === 'closed' && (record.position || pending.length || entered <= 0 || Math.abs(filled - entered) > tolerance)
      || ['cancelled', 'rejected'].includes(record.state) && (record.position || pending.length || record.fills.length || record.entries?.length)
      || record.state === 'rejected' && !record.events.some((event: PaperEvent) => event.type === 'rejected' && event.reason)) throw new Error('Invalid paper trading records')
    if (record.mode === 'paper' && ['pending', 'open'].includes(record.state)) {
      if (activeSymbols.has(symbol.id)) throw new Error('Duplicate active paper position')
      activeSymbols.add(symbol.id)
    }
    ids.add(record.id)
  }
}
