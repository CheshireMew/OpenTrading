import { ref, shallowRef } from 'vue'
import { paperStore, restorePaperRecords } from '@/modules/personal/browserPaperStore'
import { personalTransaction } from '@/modules/personal/browserDatabase'
import { browserStorageError } from '@/modules/personal/browserPersistence'
import { cw } from './locale'
import { PAPER_TRADES_STORE, paperCopy, paperJournalExport, validatePaperRecords, type PaperContext, type PaperRecord } from './paperJournalModel'
import type { AccountChange, ReplayAccount } from './replayModel'

const journals = new Set<PaperJournal>()
export async function waitForPaperWrites() { await Promise.all([...journals].map(journal => journal.flush())) }

export function createPaperJournal() {
  const records = shallowRef<PaperRecord[]>([]), error = ref(''), saving = ref(false), available = ref(false)
  const pending = new Map<string, PaperRecord>(), revisions = new Map<string, number>()
  const replayLeases = new Map<string, () => void>(), endingReplays = new Set<string>()
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  const leaseName = (sessionId: string) => 'opentrading-paper-replay:' + sessionId
  function holdReplay(sessionId: string) {
    if (!locks || replayLeases.has(sessionId)) return
    const held = new Promise<void>(resolve => replayLeases.set(sessionId, resolve))
    void locks.request(leaseName(sessionId), () => held).catch(report)
  }
  let writing: Promise<void> | undefined
  const report = (cause: unknown) => { error.value = browserStorageError(cause).message }
  function publish(record: PaperRecord) {
    records.value = [record, ...records.value.filter(row => row.id !== record.id)].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  }
  async function flush() {
    if (!available.value) {
      await ready
      if (!available.value) throw new Error(error.value || cw('browserStorageUnavailable'))
    }
    if (writing) return writing
    saving.value = true
    const operation = (async () => {
      while (pending.size) {
        const record = pending.values().next().value!
        const saved = await paperStore.save(record, revisions.get(record.id) ?? 0)
        revisions.set(record.id, saved.revision)
        if (pending.get(record.id) === record) pending.delete(record.id)
        const current = records.value.find(row => row.id === record.id)
        if (current) publish({ ...current, note: saved.note, noteUpdatedAt: saved.noteUpdatedAt })
      }
      for (const id of endingReplays) { replayLeases.get(id)?.(); replayLeases.delete(id) }
      endingReplays.clear()
      error.value = ''
    })()
    writing = operation
    try { await operation } catch (cause) { report(cause); throw cause }
    finally { writing = undefined; saving.value = false }
  }
  function enqueue(record: PaperRecord) {
    const latest = records.value.find(row => row.id === record.id)
    const copy = paperCopy({ ...record, note: latest?.note ?? record.note, noteUpdatedAt: latest?.noteUpdatedAt ?? record.noteUpdatedAt })
    publish(copy); pending.set(copy.id, copy)
    void flush().catch(() => {})
  }
  function interrupt(record: PaperRecord, at?: number) {
    if (!['pending', 'open'].includes(record.state)) return
    const time = at ?? record.events[record.events.length - 1]!.time, recordedAt = Date.now()
    record.state = 'interrupted'; record.revision++; record.updatedAt = recordedAt
    record.events.push({ type: 'interrupted', time, recordedAt, order: paperCopy(record.position ?? record.pending), fills: [] })
    enqueue(record)
  }
  async function load() {
    try {
      const rows = await paperStore.list()
      validatePaperRecords(rows)
      records.value = rows.sort((a, b) => b.updatedAt - a.updatedAt)
      for (const row of rows) revisions.set(row.id, row.revision)
      available.value = true; error.value = ''
      // A reload has no replay clock. A lease protects replays still running in another tab.
      for (const row of rows) if (row.mode === 'replay' && ['open', 'pending'].includes(row.state)) {
        if (locks) await locks.request(leaseName(row.sessionId), { ifAvailable: true }, async lease => {
          if (!lease) return
          const latest = await paperStore.get(row.id)
          if (!latest) return
          revisions.set(latest.id, latest.revision); publish(latest)
          interrupt(paperCopy(latest)); await flush()
        })
        else interrupt(paperCopy(row))
      }
      await flush()
    } catch (cause) { report(cause) }
  }
  const ready = load()
  function track(account: Pick<ReplayAccount, 'onChange' | 'trades' | 'position' | 'pending' | 'order' | 'price'>, context: () => PaperContext | undefined, restored?: PaperRecord) {
    let current = restored ? paperCopy(restored) : undefined
    let firstFill = account.trades.length - (restored?.fills.length ?? 0)
    const listener = (change: AccountChange) => {
      if (change.type === 'reset') { if (current) interrupt(current); current = undefined; firstFill = 0; return }
      const info = context()
      if (!info) return
      const recordedAt = Date.now()
      if (change.type === 'placed' && change.order) {
        if (info.mode === 'replay') holdReplay(info.sessionId)
        firstFill = account.trades.length
        current = { ...paperCopy(info), id: crypto.randomUUID(), revision: 0, createdAt: recordedAt, updatedAt: recordedAt,
          state: account.position ? 'open' : 'pending', placed: paperCopy(change.order), fills: [], events: [], lastPrice: account.price, note: '', noteUpdatedAt: 0 }
      }
      if (!current) return
      const fills = paperCopy(account.trades.slice(firstFill)), added = fills.slice(current.fills.length)
      current.revision++; current.updatedAt = recordedAt; current.lastPrice = account.price
      current.pending = account.pending ? paperCopy(account.pending) : undefined
      current.position = account.position ? paperCopy(account.position) : undefined
      current.state = account.position ? 'open' : account.pending ? 'pending' : change.type === 'cancelled' ? 'cancelled' : 'closed'
      current.fills = fills
      current.events.push({ type: change.type, time: change.time, recordedAt,
        order: account.order ? paperCopy(account.order) : undefined, fills: added })
      enqueue(current)
    }
    account.onChange = listener
    return { finish(time?: number) {
      if (current) {
        current.lastPrice = account.price
        interrupt(current, time)
        if (current.mode === 'replay') { endingReplays.add(current.sessionId); void flush().catch(() => {}) }
      }
      current = undefined
    },
      dispose() { if (account.onChange === listener) account.onChange = undefined } }
  }
  async function saveNote(id: string, note: string) {
    await flush()
    const saved = await paperStore.note(id, note), current = records.value.find(row => row.id === id)
    if (current) publish({ ...current, note: saved.note, noteUpdatedAt: saved.noteUpdatedAt })
  }
  async function importRecords(text: string) {
    let backup: ReturnType<typeof paperJournalExport>
    try {
      backup = JSON.parse(text)
      if (backup.format !== 'opentrading-paper-journal' || backup.version !== 1) throw new Error()
      validatePaperRecords(backup.records)
    } catch { throw new Error(cw('paperImportInvalid')) }
    await flush()
    await personalTransaction([PAPER_TRADES_STORE], 'readwrite', tx => restorePaperRecords(tx, backup.records))
    return backup.records.length
  }
  async function retry() { if (!available.value) await load(); else await flush() }
  const journal = { records, error, saving, available, ready, track, flush, saveNote, importRecords, retry,
    dispose() { void flush().then(() => journals.delete(journal)).catch(() => {}) } }
  journals.add(journal)
  return journal
}
export type PaperJournal = ReturnType<typeof createPaperJournal>
