import type { ChartSymbol } from './api'
import type { AccountChange, ReplayOrder, ReplayPosition, ReplayTrade } from './replayModel'

export const PAPER_TRADES_STORE = 'paper-trades'
export type PaperMode = 'paper' | 'replay'
export type PaperState = 'pending' | 'open' | 'closed' | 'cancelled' | 'interrupted'
export type PaperContext = { mode: PaperMode; sessionId: string; symbol: ChartSymbol; timeframe: string }
export type PaperEvent = {
  type: AccountChange['type'] | 'interrupted'; time: number; recordedAt: number
  order?: ReplayOrder | ReplayPosition; fills: ReplayTrade[]
}
export type PaperRecord = PaperContext & {
  id: string; revision: number; createdAt: number; updatedAt: number; state: PaperState
  placed: ReplayOrder; pending?: ReplayOrder; position?: ReplayPosition
  fills: ReplayTrade[]; events: PaperEvent[]; lastPrice: number; note: string; noteUpdatedAt: number
}
export const paperCopy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
export const recordProfit = (record: PaperRecord) => record.fills.reduce((sum, fill) => sum + fill.profit, 0)
export const paperUnit = (record: PaperRecord) => record.symbol.metadata?.quote_unit === 'points' ? 'points:' + record.symbol.id : record.symbol.currency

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
    execution: { fees: 0, slippage: 0, funding: 0, offlineExecution: false,
      replayIntrabarRule: 'Stops before targets when OHLC order is ambiguous; historical replay is not tick data.',
      timestamps: 'Unix milliseconds; event time is market/replay time, recordedAt is browser wall time.',
      returns: 'Gross price difference times quantity and direction. No initial account balance or leverage is assumed.' },
    summary: paperSummary(records), records: paperCopy(records) }
}

const object = (value: any) => value && typeof value === 'object' && !Array.isArray(value)
const positive = (value: any) => typeof value === 'number' && Number.isFinite(value) && value > 0
const timestamp = (value: any) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8.64e15
function validOrder(value: any, pending: boolean): boolean {
  return object(value) && [1, -1].includes(value.side) && positive(value.price) && positive(value.quantity)
    && (pending ? ['market', 'limit'].includes(value.kind) && timestamp(value.createdAt) : timestamp(value.enteredAt))
    && Array.isArray(value.exits) && new Set(value.exits.map((exit: any) => exit?.target)).size === value.exits.length
    && value.exits.every((exit: any) => object(exit) && /^exit:[1-9]\d*$/.test(exit.target) && ['tp', 'sl'].includes(exit.kind)
      && positive(exit.price) && timestamp(exit.since) && (exit.quantity === undefined || positive(exit.quantity) && exit.quantity <= value.quantity))
}
function validFill(fill: any): boolean {
  return object(fill) && [1, -1].includes(fill.side) && positive(fill.quantity) && positive(fill.entry) && positive(fill.exit)
    && timestamp(fill.enteredAt) && timestamp(fill.exitedAt)
    && ['manual', 'tp', 'sl'].includes(fill.reason) && Number.isFinite(fill.profit)
    && Math.abs(fill.profit - (fill.exit - fill.entry) * fill.quantity * fill.side) <= Math.max(1, Math.abs(fill.profit)) * 1e-9
}
export function validatePaperRecords(value: unknown): asserts value is PaperRecord[] {
  if (!Array.isArray(value)) throw new Error('Invalid paper trading records')
  const ids = new Set<string>(), activeSymbols = new Set<string>()
  for (const record of value) {
    const symbol = record?.symbol
    if (!object(record) || typeof record.id !== 'string' || !record.id || ids.has(record.id)
      || !Number.isSafeInteger(record.revision) || record.revision < 1 || !['paper', 'replay'].includes(record.mode)
      || typeof record.sessionId !== 'string' || !record.sessionId || typeof record.timeframe !== 'string' || !record.timeframe
      || !object(symbol) || !['id', 'symbol', 'name', 'currency', 'exchange', 'market'].every(key => typeof symbol[key] === 'string')
      || symbol.timezone !== undefined && typeof symbol.timezone !== 'string' || symbol.session !== undefined && typeof symbol.session !== 'string'
      || !symbol.id || !Array.isArray(symbol.timeframes) || !symbol.timeframes.every((tf: unknown) => typeof tf === 'string')
      || !timestamp(record.createdAt) || !timestamp(record.updatedAt) || !positive(record.lastPrice)
      || typeof record.note !== 'string' || !timestamp(record.noteUpdatedAt) || !validOrder(record.placed, true)
      || !['pending', 'open', 'closed', 'cancelled', 'interrupted'].includes(record.state)
      || !Array.isArray(record.fills) || !record.fills.every(validFill)
      || record.pending !== undefined && !validOrder(record.pending, true) || record.position !== undefined && !validOrder(record.position, false)
      || record.pending && record.position
      || !Array.isArray(record.events) || !record.events.length || !record.events.every((event: any) => object(event)
        && ['placed', 'filled', 'moved', 'protection', 'cancelled', 'closed', 'interrupted'].includes(event.type)
        && timestamp(event.time) && timestamp(event.recordedAt) && Array.isArray(event.fills) && event.fills.every(validFill)
        && (event.order === undefined || object(event.order) && validOrder(event.order, 'kind' in event.order)))) throw new Error('Invalid paper trading records')
    const filled = record.fills.reduce((sum: number, fill: ReplayTrade) => sum + fill.quantity, 0), tolerance = record.placed.quantity * 1e-9
    if (record.fills.some((fill: ReplayTrade) => fill.side !== record.placed.side)
      || filled > record.placed.quantity + tolerance
      || record.state === 'open' && (!record.position || record.pending || Math.abs(filled + record.position.quantity - record.placed.quantity) > tolerance)
      || record.state === 'pending' && (!record.pending || record.position || record.fills.length)
      || record.state === 'closed' && (record.position || record.pending || Math.abs(filled - record.placed.quantity) > tolerance)
      || record.state === 'cancelled' && (record.position || record.pending || record.fills.length)) throw new Error('Invalid paper trading records')
    if (record.mode === 'paper' && ['pending', 'open'].includes(record.state)) {
      if (activeSymbols.has(symbol.id)) throw new Error('Duplicate active paper position')
      activeSymbols.add(symbol.id)
    }
    ids.add(record.id)
  }
}
