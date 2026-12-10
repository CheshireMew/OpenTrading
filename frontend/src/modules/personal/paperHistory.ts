import { PAPER_TRADES_STORE, recordEntries, recordProfit, recordQuantity, recordPriceCosts, paperUnit, type PaperRecord } from '@/modules/chartWorkspace/paperJournalModel'

export const PAPER_HISTORY = 'paper-history', PAPER_STATS = 'paper-history-stats'
export function historyRow(row: PaperRecord) {
  const entries = recordEntries(row), quantity = entries.reduce((sum, entry) => sum + entry.quantity, 0)
  return { id: row.id, updatedAt: row.updatedAt, mode: row.mode, state: row.state, symbol: row.symbol, symbolId: row.symbol.id,
    side: row.placed.side, entryAt: row.fills[0]?.enteredAt ?? row.position?.enteredAt ?? row.placed.createdAt,
    entryPrice: row.position?.price ?? (quantity ? entries.reduce((sum, entry) => sum + entry.price * entry.quantity, 0) / quantity : row.pending?.price ?? row.placed.price),
    quantity: recordQuantity(row), profit: recordProfit(row), unit: paperUnit(row), note: row.note,
    grossProfit: row.fills.reduce((sum, fill) => sum + fill.profit, 0),
    fees: row.fills.reduce((sum, fill) => sum + (fill.entryFee ?? 0) + (fill.exitFee ?? 0), 0),
    fundingPaid: (row.funding ?? []).reduce((sum, payment) => sum + payment.payment, 0), costs: recordPriceCosts(row),
    fundingEnd: row.fills.reduce((latest, fill) => Math.max(latest, fill.exitedAt), 0), fundingThrough: 0,
    fundingPending: row.mode === 'paper' && entries.some(entry => entry.fundingEnabled) && row.fills.length ? 'paper' : undefined,
    books: entries.map(entry => entry.bookId).filter((id): id is string => !!id) }
}
export type PaperHistoryRow = ReturnType<typeof historyRow>
export type PaperHistoryFilter = { mode?: string; symbolId?: string; state?: string; from?: number; to?: number }
type Cell = { key: string; mode: PaperRecord['mode']; symbol: PaperRecord['symbol']; state: string; unit: string; count: number; closed: number; wins: number; losses: number; breakeven: number; realized: number; grossProfit: number; fees: number; fundingPaid: number; costs: {spread:number;slippage:number;impact:number} }
const cellKey = (row: PaperHistoryRow) => JSON.stringify([row.mode, row.symbolId, row.state, row.unit])
function adjust(old: Cell | undefined, row: PaperHistoryRow, direction: number): Cell {
  const cell = old ?? { key: cellKey(row), mode: row.mode, symbol: row.symbol, state: row.state, unit: row.unit,
    count: 0, closed: 0, wins: 0, losses: 0, breakeven: 0, realized: 0, grossProfit:0, fees:0, fundingPaid:0, costs:{spread:0,slippage:0,impact:0} }
  cell.count += direction; cell.realized += direction * row.profit
  for (const field of ['grossProfit', 'fees', 'fundingPaid'] as const) cell[field] += direction * row[field]
  for (const field of ['spread', 'slippage', 'impact'] as const) cell.costs[field] += direction * row.costs[field]
  if (row.state === 'closed') {
    cell.closed += direction
    cell[row.profit > 0 ? 'wins' : row.profit < 0 ? 'losses' : 'breakeven'] += direction
  }
  return cell
}
const value = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error)
})
export async function saveHistory(tx: IDBTransaction, record: PaperRecord) {
  const history = tx.objectStore(PAPER_HISTORY), stats = tx.objectStore(PAPER_STATS)
  const previous: PaperHistoryRow | undefined = await value(history.get(record.id))
  const row = historyRow(record)
  row.fundingThrough = previous?.fundingThrough ?? 0
  // Keep the same 24-hour overlap as the live funding loader, including after
  // a reload: a settlement may be published after its position has closed.
  if (row.fundingEnd + 86_400_000 <= row.fundingThrough) row.fundingPending = undefined
  for (const [item, direction] of [[previous, -1], [row, 1]] as const) if (item) {
    const cell = adjust(await value(stats.get(cellKey(item))), item, direction)
    if (cell.count) stats.put(cell); else stats.delete(cell.key)
  }
  history.put(row)
}
export function upgradePaperHistory(db: IDBDatabase, tx: IDBTransaction) {
  const records = tx.objectStore(PAPER_TRADES_STORE)
  if (!records.indexNames.contains('state')) records.createIndex('state', 'state')
  const history = db.objectStoreNames.contains(PAPER_HISTORY) ? tx.objectStore(PAPER_HISTORY) : db.createObjectStore(PAPER_HISTORY, { keyPath: 'id' })
  if (!history.indexNames.contains('updated')) {
    history.createIndex('updated', ['updatedAt', 'id'])
    for (const field of ['mode', 'symbolId', 'state']) history.createIndex(field, [field, 'updatedAt', 'id'])
    history.createIndex('book', 'books', { multiEntry: true })
  }
  if (!history.indexNames.contains('funding-pending')) history.createIndex('funding-pending', 'fundingPending')
  const stats = db.objectStoreNames.contains(PAPER_STATS) ? tx.objectStore(PAPER_STATS) : db.createObjectStore(PAPER_STATS, { keyPath: 'key' }), cells = new Map<string, Cell>()
  history.clear(); stats.clear()
  // One upgrade pass, one full record at a time. Ordinary launches read only
  // the state index; the original journal and its events remain untouched.
  const request = records.openCursor()
  request.onsuccess = () => {
    const cursor = request.result
    if (!cursor) { for (const cell of cells.values()) stats.put(cell); return }
    const row = historyRow(cursor.value)
    history.put(row); cells.set(cellKey(row), adjust(cells.get(cellKey(row)), row, 1)); cursor.continue()
  }
}
const matches = (row: PaperHistoryRow, filter: PaperHistoryFilter) => (!filter.mode || row.mode === filter.mode)
  && (!filter.symbolId || row.symbolId === filter.symbolId) && (!filter.state || row.state === filter.state)
  && row.entryAt >= (filter.from ?? -Infinity) && row.entryAt < (filter.to ?? Infinity)
export async function historyPage(tx: IDBTransaction, filter: PaperHistoryFilter, offset = 0, limit = 50) {
  const history = tx.objectStore(PAPER_HISTORY), cells: Cell[] = await value(tx.objectStore(PAPER_STATS).getAll())
  const symbols = [...new Map(cells.map(cell => [cell.symbol.id, cell.symbol])).values()]
  const dates = filter.from != null || filter.to != null
  const summaries = new Map<string, Omit<Cell, 'key' | 'symbol' | 'state'>>()
  let count = 0
  function add(cell: Omit<Cell, 'key' | 'symbol' | 'state'>) {
    count += cell.count
    const key = cell.mode + ':' + cell.unit, previous = summaries.get(key)
    if (previous) for (const field of ['count', 'closed', 'wins', 'losses', 'breakeven', 'realized'] as const) previous[field] += cell[field]
    else summaries.set(key, { ...cell })
  }
  if (!dates) for (const cell of cells) if ((!filter.mode || cell.mode === filter.mode)
      && (!filter.symbolId || cell.symbol.id === filter.symbolId) && (!filter.state || cell.state === filter.state)) add(cell)
  const field = filter.symbolId ? 'symbolId' : filter.state ? 'state' : filter.mode ? 'mode' : undefined
  const prefix = field ? filter[field] : undefined
  const range = prefix ? IDBKeyRange.bound([prefix, -Infinity, ''], [prefix, Infinity, []]) : undefined
  const rows: PaperHistoryRow[] = [], ids: string[] = []
  let seen = 0
  await new Promise<void>((resolve, reject) => {
    const request = history.index(field ?? 'updated').openCursor(range, 'prev')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return resolve()
      const row: PaperHistoryRow = cursor.value
      if (matches(row, filter)) {
        if (dates) add(adjust(undefined, row, 1))
        if (seen++ >= offset && rows.length < limit) { rows.push(row); ids.push(row.id) }
      }
      if (!dates && rows.length >= limit) resolve(); else cursor.continue()
    }
  })
  return { rows, ids, count, symbols, summary: [...summaries.values()].map(cell => ({ ...cell, winRate: cell.closed ? cell.wins / cell.closed : null })) }
}
