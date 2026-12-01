import { idbValue, personalTransaction } from './browserDatabase'
import { sameStoredValue } from './browserPersistence'
import { PAPER_TRADES_STORE, validatePaperRecords, type PaperRecord } from '@/modules/chartWorkspace/paperJournalModel'

type StoredRecord = PaperRecord & { activePaperSymbol?: string }
const storedRecord = (row: PaperRecord): StoredRecord => ({ ...row,
  activePaperSymbol: row.mode === 'paper' && ['open', 'pending'].includes(row.state) ? row.symbol.id : undefined })
const publicRecord = ({ activePaperSymbol: _key, ...row }: StoredRecord): PaperRecord => row
export const paperStore = {
  list: () => personalTransaction([PAPER_TRADES_STORE], 'readonly', async tx => (await idbValue<StoredRecord[]>(tx.objectStore(PAPER_TRADES_STORE).getAll())).map(publicRecord)),
  get: (id: string) => personalTransaction([PAPER_TRADES_STORE], 'readonly', async tx => {
    const row: StoredRecord | undefined = await idbValue(tx.objectStore(PAPER_TRADES_STORE).get(id))
    return row && publicRecord(row)
  }),
  save: (record: PaperRecord, expectedRevision: number) => personalTransaction([PAPER_TRADES_STORE], 'readwrite', async tx => {
    const store = tx.objectStore(PAPER_TRADES_STORE), old: PaperRecord | undefined = await idbValue(store.get(record.id))
    if ((old?.revision ?? 0) !== expectedRevision) throw new Error('Paper trading records changed in another tab; reload before trading')
    if (record.mode === 'paper' && ['open', 'pending'].includes(record.state)) {
      const active: PaperRecord | undefined = await idbValue(store.index('active-paper-symbol').get(record.symbol.id))
      if (active && active.id !== record.id) throw new Error('Paper trading records changed in another tab; reload before trading')
    }
    const saved = { ...record, note: old?.note ?? record.note, noteUpdatedAt: old?.noteUpdatedAt ?? record.noteUpdatedAt }
    store.put(storedRecord(saved))
    return saved
  }),
  note: (id: string, note: string) => personalTransaction([PAPER_TRADES_STORE], 'readwrite', async tx => {
    const store = tx.objectStore(PAPER_TRADES_STORE), row: PaperRecord | undefined = await idbValue(store.get(id))
    if (!row) throw new Error('Paper trading record not found')
    row.note = note; row.noteUpdatedAt = Date.now(); store.put(row)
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
  for (const record of records) if (!all.some(old => old.id === record.id)) store.put(storedRecord(record))
}
