import { idbValue, personalTransaction } from './browserDatabase'
import { sameStoredValue } from './browserPersistence'
import { capitalUnit } from '../paper/capital'
import { PAPER_TRADES_STORE, validatePaperRecords, type PaperRecord } from '../paper/records'
import { PAPER_HISTORY, PAPER_STATS, historyPage, saveHistory, type PaperHistoryFilter, type PaperHistoryRow } from './paperHistory'

type StoredRecord = PaperRecord & { activePaperSymbol?: string }
const storedRecord = (row: PaperRecord): StoredRecord => ({ ...row,
  activePaperSymbol: row.mode === 'paper' && ['open', 'pending'].includes(row.state) ? row.symbol.id : undefined })
const publicRecord = ({ activePaperSymbol: _key, ...row }: StoredRecord): PaperRecord => row
const capitalKey = 'paper-capital-versions'
const versions = async (tx: IDBTransaction) =>
  await idbValue<Record<string, number> | undefined>(tx.objectStore('metadata').get(capitalKey)) ?? {}
function checkVersion(current: Record<string, number>, unit: string, expected: number) {
  if ((current[unit] ?? 0) !== expected) throw new Error('Paper trading records changed in another tab; reload before trading')
}
async function advanceVersion(tx: IDBTransaction, unit: string, expected?: number) {
  const current = await versions(tx)
  if (expected !== undefined) checkVersion(current, unit, expected)
  current[unit] = (current[unit] ?? 0) + 1
  tx.objectStore('metadata').put(current, capitalKey)
}
async function activeRecords(tx: IDBTransaction) {
  const index = tx.objectStore(PAPER_TRADES_STORE).index('state')
  return (await Promise.all(['open', 'pending'].map(state => idbValue<StoredRecord[]>(index.getAll(state))))).flat().map(publicRecord)
}
export const paperStore = {
  accounts: () => personalTransaction([PAPER_HISTORY, PAPER_STATS, PAPER_TRADES_STORE], 'readonly', async tx => {
    const cells = await idbValue<any[]>(tx.objectStore(PAPER_STATS).getAll())
    const pending = await idbValue<PaperHistoryRow[]>(tx.objectStore(PAPER_HISTORY).index('funding-pending').getAll('paper'))
    const records = await Promise.all(pending.map(row => idbValue<StoredRecord>(tx.objectStore(PAPER_TRADES_STORE).get(row.id)).then(publicRecord)))
    return {cells:cells.filter(cell => cell.mode === 'paper'), records}
  }),
  fundingChecked: (symbolId: string, through: number) => personalTransaction([PAPER_HISTORY], 'readwrite', async tx => {
    const store = tx.objectStore(PAPER_HISTORY)
    const pending = await idbValue<PaperHistoryRow[]>(store.index('funding-pending').getAll('paper'))
    for (const row of pending) if (row.symbolId === symbolId) {
      row.fundingThrough = Math.max(row.fundingThrough, through)
      if (row.fundingEnd + 86_400_000 <= through) row.fundingPending = undefined
      store.put(row)
    }
  }),
  active: () => personalTransaction([PAPER_TRADES_STORE], 'readonly', activeRecords),
  snapshot: () => personalTransaction([PAPER_TRADES_STORE, 'metadata'], 'readonly', async tx =>
    ({ rows: await activeRecords(tx), versions: await versions(tx) })),
  checkCapital: (unit: string, expected: number) => personalTransaction(['metadata'], 'readonly', async tx =>
    checkVersion(await versions(tx), unit, expected)),
  history: (filter: PaperHistoryFilter = {}, offset = 0, limit = 50) => personalTransaction([PAPER_HISTORY, PAPER_STATS], 'readonly', tx => historyPage(tx, filter, offset, limit)),
  forBook: (book: string) => personalTransaction([PAPER_HISTORY, PAPER_TRADES_STORE], 'readonly', async tx => {
    const row = await idbValue<PaperHistoryRow | undefined>(tx.objectStore(PAPER_HISTORY).index('book').get(book))
    const record = row && await idbValue<StoredRecord>(tx.objectStore(PAPER_TRADES_STORE).get(row.id))
    return record && publicRecord(record)
  }),
  filtered: (filter: PaperHistoryFilter) => personalTransaction([PAPER_HISTORY, PAPER_STATS, PAPER_TRADES_STORE], 'readonly', async tx => {
    const page = await historyPage(tx, filter, 0, Infinity)
    return Promise.all(page.ids.map(id => idbValue<StoredRecord>(tx.objectStore(PAPER_TRADES_STORE).get(id)).then(publicRecord)))
  }),
  list: () => personalTransaction([PAPER_TRADES_STORE], 'readonly', async tx => (await idbValue<StoredRecord[]>(tx.objectStore(PAPER_TRADES_STORE).getAll())).map(publicRecord)),
  get: (id: string) => personalTransaction([PAPER_TRADES_STORE], 'readonly', async tx => {
    const row: StoredRecord | undefined = await idbValue(tx.objectStore(PAPER_TRADES_STORE).get(id))
    return row && publicRecord(row)
  }),
  save: (record: PaperRecord, expectedRevision: number, expectedCapital = 0) => personalTransaction([PAPER_TRADES_STORE], 'readwrite', async tx => {
    const store = tx.objectStore(PAPER_TRADES_STORE), old: PaperRecord | undefined = await idbValue(store.get(record.id))
    if ((old?.revision ?? 0) !== expectedRevision) throw new Error('Paper trading records changed in another tab; reload before trading')
    // A per-symbol check cannot protect the cash shared by BTC and ETH.
    // Serialize the balance, active record and history in the same transaction.
    if (record.mode === 'paper') await advanceVersion(tx, capitalUnit(record.symbol), expectedCapital)
    if (record.mode === 'paper' && ['open', 'pending'].includes(record.state)) {
      const active: PaperRecord | undefined = await idbValue(store.index('active-paper-symbol').get(record.symbol.id))
      if (active && active.id !== record.id) throw new Error('Paper trading records changed in another tab; reload before trading')
    }
    const saved = { ...record, note: old?.note ?? record.note, noteUpdatedAt: old?.noteUpdatedAt ?? record.noteUpdatedAt }
    store.put(storedRecord(saved))
    await saveHistory(tx, saved)
    return saved
  }),
  note: (id: string, note: string) => personalTransaction([PAPER_TRADES_STORE], 'readwrite', async tx => {
    const store = tx.objectStore(PAPER_TRADES_STORE), row: PaperRecord | undefined = await idbValue(store.get(id))
    if (!row) throw new Error('Paper trading record not found')
    row.note = note; row.noteUpdatedAt = Date.now(); store.put(row)
    await saveHistory(tx, row)
    return row
  }),
}

/** A backup merge is atomic; it never overwrites a different history with the same ID. */
export async function restorePaperRecords(tx: IDBTransaction, records: PaperRecord[]) {
  validatePaperRecords(records)
  const store = tx.objectStore(PAPER_TRADES_STORE), all = (await idbValue<StoredRecord[]>(store.getAll())).map(publicRecord)
  const merged = new Map(all.map(row => [row.id, row]))
  for (const record of records) {
    const old = merged.get(record.id)
    if (old && !sameStoredValue(old, record)) throw new Error('Paper trading backup conflicts with existing records')
    merged.set(record.id, record)
  }
  validatePaperRecords([...merged.values()])
  const changed = new Set<string>()
  for (const record of records) if (!all.some(old => old.id === record.id)) {
    store.put(storedRecord(record)); await saveHistory(tx, record)
    if (record.mode === 'paper') changed.add(capitalUnit(record.symbol))
  }
  for (const unit of changed) await advanceVersion(tx, unit)
}
