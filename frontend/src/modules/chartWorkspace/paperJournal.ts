import { ref, shallowRef } from 'vue'
import { paperStore, restorePaperRecords } from '@/modules/personal/browserPaperStore'
import { personalTransaction } from '@/modules/personal/browserDatabase'
import { browserStorageError } from '@/modules/personal/browserPersistence'
import { cw } from './locale'
import { capitalUnit } from './paperCapital'
import { PAPER_TRADES_STORE, paperCopy, paperJournalExport, validatePaperRecords, type PaperContext, type PaperRecord } from './paperJournalModel'
import type { AccountChange, ReplayAccount } from './replayModel'

const journals = new Set<PaperJournal>()
export async function waitForPaperWrites() { await Promise.all([...journals].map(journal => journal.flush())) }

export function createPaperJournal() {
  const records = shallowRef<PaperRecord[]>([]), error = ref(''), saving = ref(false), available = ref(false)
  const historyVersion = ref(0)
  const fundingReads = new Set<Promise<void>>()
  const pending = new Map<string, PaperRecord>(), revisions = new Map<string, number>()
  let capitalVersions: Record<string, number> = {}
  const replayLeases = new Map<string, () => void>(), endingReplays = new Set<string>()
  const replayLeaseTasks=new Map<string,Promise<unknown>>()
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  const leaseName = (sessionId: string) => 'opentrading-paper-replay:' + sessionId
  function holdReplay(sessionId: string) {
    if (!locks || replayLeases.has(sessionId)) return
    const held = new Promise<void>(resolve => replayLeases.set(sessionId, resolve))
    const task=locks.request(leaseName(sessionId), () => held).catch(report)
    replayLeaseTasks.set(sessionId,task)
    void task.finally(()=>{if(replayLeaseTasks.get(sessionId)===task)replayLeaseTasks.delete(sessionId)})
  }
  let writing: Promise<void> | undefined
  const report = (cause: unknown) => { error.value = browserStorageError(cause).message }
  function publish(record: PaperRecord) {
    let terminal = 0
    records.value = [record, ...records.value.filter(row => row.id !== record.id)].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .filter(row => ['open', 'pending'].includes(row.state) || pending.has(row.id) || terminal++ < 100)
    for (const id of revisions.keys()) if (!pending.has(id) && !records.value.some(row => row.id === id)) revisions.delete(id)
  }
  async function flush() {
    await Promise.all(fundingReads)
    if (!available.value) {
      await ready
      if (!available.value) throw new Error(error.value || cw('browserStorageUnavailable'))
    }
    if (writing) return writing
    saving.value = true
    const operation = (async () => {
      while (pending.size||endingReplays.size) {
        while(pending.size){
          const record = pending.values().next().value!
          const unit = capitalUnit(record.symbol), version = capitalVersions[unit] ?? 0
          const saved = await paperStore.save(record, revisions.get(record.id) ?? 0, version)
          if (record.mode === 'paper') capitalVersions[unit] = version + 1
          historyVersion.value++
          revisions.set(record.id, saved.revision)
          if (pending.get(record.id) === record) pending.delete(record.id)
          const current = records.value.find(row => row.id === record.id)
          if (current) publish({ ...current, note: saved.note, noteUpdatedAt: saved.noteUpdatedAt })
        }
        const ending=[...endingReplays];endingReplays.clear()
        for (const id of ending) { replayLeases.get(id)?.(); replayLeases.delete(id) }
        // A resolved callback can still appear in navigator.locks.query until
        // its request settles. Exit/restore must observe the actual release.
        await Promise.all(ending.map(id=>replayLeaseTasks.get(id)))
      }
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
      const snapshot = await paperStore.snapshot()
      const rows = snapshot.rows
      capitalVersions = snapshot.versions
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
  function track(account: Pick<ReplayAccount, 'onChange' | 'trades' | 'entries' | 'position' | 'pending' | 'pendingOrders' | 'order' | 'price' | 'initialBalance' | 'funding' | 'pointValue'>, context: () => PaperContext | undefined, restored?: PaperRecord, resumeAt?:number) {
    let current = restored ? paperCopy(restored) : undefined
    let firstFill = account.trades.length - (restored?.fills.length ?? 0)
    const listener = (change: AccountChange) => {
      if (change.type === 'reset') { if (current) interrupt(current); current = undefined; firstFill = 0; return }
      const info = context()
      if (!info) return
      const recordedAt = Date.now()
      if (change.type === 'funding' && change.funding) {
        // Settlements may arrive after this book closed and another one opened.
        const payment = change.funding
        const task = (async () => {
          const saved = records.value.find(row => row.sessionId === info.sessionId && row.entries?.some(entry => entry.bookId === payment.bookId))
            ?? await paperStore.forBook(payment.bookId)
          if (!saved || saved.sessionId !== info.sessionId || saved.funding?.some(row => row.id === payment.id)) return
          if (!revisions.has(saved.id)) revisions.set(saved.id, saved.revision)
          const updated = paperCopy(saved)
          updated.funding = [...(updated.funding ?? []), payment]; updated.revision++; updated.updatedAt = recordedAt
          if (updated.position?.bookId === payment.bookId && account.position?.bookId === payment.bookId) {
            updated.position = paperCopy(account.position)
          }
          updated.events.push({ type: 'funding', time: change.time, recordedAt, fills: [], funding: payment })
          if (current?.id === updated.id) current = updated
          enqueue(updated)
        })()
        fundingReads.add(task); void task.catch(report).finally(() => fundingReads.delete(task)); return
      }
      if (change.type === 'rejected' && change.order && (!current || !['open', 'pending'].includes(current.state))) {
        enqueue({ ...paperCopy(info), id: crypto.randomUUID(), revision: 1, createdAt: recordedAt, updatedAt: recordedAt,
          state: 'rejected', placed: paperCopy(change.order), pendingOrders: [], entries: [], fills: [],
          events: [{ type: 'rejected', time: change.time, recordedAt, order: paperCopy(change.order), fills: [], reason: change.reason }],
          initialBalance: account.initialBalance,pointValue:account.pointValue, lastPrice: account.price, note: '', noteUpdatedAt: 0 })
        return
      }
      if (change.type === 'placed' && change.order && (!current || !['open', 'pending'].includes(current.state))) {
        if (info.mode === 'replay') holdReplay(info.sessionId)
        firstFill = account.trades.length
        current = { ...paperCopy(info), id: crypto.randomUUID(), revision: 0, createdAt: recordedAt, updatedAt: recordedAt,
          state: account.position ? 'open' : 'pending', placed: paperCopy(change.order), fills: [], events: [], lastPrice: account.price, note: '', noteUpdatedAt: 0 }
      }
      if (!current) return
      const fills = paperCopy(account.trades.slice(firstFill)), added = fills.slice(current.fills.length)
      current.revision++; current.updatedAt = recordedAt; current.lastPrice = account.price
      current.pending = account.pending ? paperCopy(account.pending) : undefined
      current.pendingOrders = paperCopy(account.pendingOrders)
      current.entries = paperCopy(account.entries)
      current.funding = paperCopy(account.funding.filter(payment => account.entries.some(entry => entry.bookId === payment.bookId)))
      current.initialBalance = account.initialBalance
      current.pointValue=account.pointValue
      current.position = account.position ? paperCopy(account.position) : undefined
      current.state = account.position ? 'open' : account.pending ? 'pending' : account.entries.length ? 'closed' : change.type==='rejected'?'rejected':'cancelled'
      current.fills = fills
      current.events.push({ type: change.type, time: change.time, recordedAt,
        order: change.order ? paperCopy(change.order) : account.order ? paperCopy(account.order) : undefined, fills: added, reason: change.reason })
      enqueue(current)
    }
    account.onChange = listener
    if(restored&&context()?.mode==='replay'){
      holdReplay(restored.sessionId)
      current!.state=account.position?'open':account.pending?'pending':current!.state
      current!.revision++;current!.updatedAt=Date.now()
      current!.events.push({type:'resumed',time:resumeAt??current!.events[current!.events.length-1]!.time,recordedAt:Date.now(),fills:[]})
      enqueue(current!)
    }
    return { finish(time?: number) {
      if (current) {
        current.lastPrice = account.price
        interrupt(current, time)
        if (current.mode === 'replay') { endingReplays.add(current.sessionId); void flush().catch(() => {}) }
      }
      current = undefined
    },
      get recordId(){return current?.id},
      dispose() { if (account.onChange === listener) account.onChange = undefined } }
  }
  async function saveNote(id: string, note: string) {
    await flush()
    const saved = await paperStore.note(id, note), current = records.value.find(row => row.id === id)
    if (current) publish({ ...current, note: saved.note, noteUpdatedAt: saved.noteUpdatedAt })
    historyVersion.value++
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
    historyVersion.value++
    return backup.records.length
  }
  async function retry() { if (!available.value) await load(); else await flush() }
  async function withCapital<T>(unit:string, operation:()=>Promise<T>) {
    const checked = async () => {
      await flush()
      try { await paperStore.checkCapital(unit, capitalVersions[unit] ?? 0) }
      catch (cause) { report(cause); throw cause }
      return operation()
    }
    return locks ? locks.request('opentrading-paper-capital:'+unit,checked) : checked()
  }
  const journal = { records, error, saving, available, ready, historyVersion, track, flush, saveNote, importRecords, retry, withCapital,
    dispose() { void flush().then(() => journals.delete(journal)).catch(() => {}) } }
  journals.add(journal)
  return journal
}
export type PaperJournal = ReturnType<typeof createPaperJournal>
