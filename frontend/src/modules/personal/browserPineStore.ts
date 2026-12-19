import type { PineRun, PineRecords, PineRunPage } from '@/modules/chartWorkspace/generatedContracts'
import { browserStorageError, sameStoredValue } from './browserPersistence'

const HISTORY = 'pine-history'
export const PINE_STORES = ['pine-runs', 'pine-rows', HISTORY]
const [RUNS, ROWS] = ['pine-runs', 'pine-rows'] as const
export type SavedPineRun = { run: PineRun; result?: Record<string, any>; counts?: Record<string, number> }
export type PineHistoryQuery = { query?: string; status?: string; symbol?: string; offset?: number; limit?: number }
// Only old-store upgrades and explicit backup imports accept the retired scalar.
function migrateProgress(run: PineRun): PineRun {
  return { ...run, progress: typeof run.progress === 'object' ? run.progress : null }
}
const runRange = (id: string) => IDBKeyRange.bound([id], [id, []])
const rowRange = (id: string, kind: string, offset = 0) => IDBKeyRange.bound([id, kind, offset], [id, kind, Number.MAX_SAFE_INTEGER])

// Keep search independent of script source and backtest results. All mutations,
// including restore and old-store migration, share the same IDB transaction.
function historyKey(run: PineRun): [number, string, string, string, string] {
  return [run.created_at ?? 0, run.id, run.status ?? '', run.request?.symbol ?? '',
    run.request?.script_name ?? run.request?.script_id ?? '']
}
export function upgradePineHistory(database: IDBDatabase, tx: IDBTransaction, backfill: boolean) {
  const history = database.createObjectStore(HISTORY)
  if (!backfill) return
  const cursor = tx.objectStore(RUNS).openCursor()
  cursor.onsuccess = () => {
    const row = cursor.result
    if (!row) return
    history.put(1, historyKey(row.value.run))
    row.continue()
  }
}

function writeRun(tx: IDBTransaction, id: string, value: SavedPineRun, result?: Record<string, any>) {
  const stored = { ...value }
  if (result !== undefined) {
    stored.result = {}; stored.counts = {}
    const rows = tx.objectStore(ROWS)
    rows.delete(runRange(id))
    // Queue bounded chunks. Subsequent chunks are enqueued from an IDB success
    // event so the same atomic transaction remains active without a long UI loop.
    for (const [kind, values] of Object.entries(result)) {
      if (!Array.isArray(values)) { stored.result[kind] = values; continue }
      stored.counts[kind] = values.length
      const chunk = (offset: number) => {
        const end = Math.min(offset + 512, values.length)
        for (let index = offset; index < end; index++) {
          const request = rows.put(values[index], [id, kind, index])
          if (index === end - 1 && end < values.length) request.onsuccess = () => chunk(end)
        }
      }
      chunk(0)
    }
  }
  tx.objectStore(RUNS).put(stored, id)
  tx.objectStore(HISTORY).put(1, historyKey(stored.run))
  return stored
}

export function upgradePineStore(database: IDBDatabase, tx: IDBTransaction) {
  database.createObjectStore(RUNS)
  database.createObjectStore(ROWS)
  // Consume the actual v1 records one at a time. IDB upgrade rollback preserves
  // the complete old store if any metadata or row write fails.
  const records = tx.objectStore('records'), cursor = records.openCursor()
  cursor.onsuccess = () => {
    const row = cursor.result
    if (!row) return
    if (String(row.key).startsWith('pine-run:')) {
      const value = row.value as SavedPineRun
      writeRun(tx, value.run.id, { run: migrateProgress(value.run) }, value.result)
      row.delete()
    }
    row.continue()
  }
}

function transact<T>(db: IDBDatabase, stores: string[], mode: IDBTransactionMode,
  work: (tx: IDBTransaction, result: (value: T) => void, fail: (cause: unknown) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode)
    let value: T, cause: unknown
    const fail = (error: unknown) => { cause = error; tx.abort() }
    tx.oncomplete = () => resolve(value)
    tx.onabort = () => reject(browserStorageError(cause ?? tx.error))
    try { work(tx, result => { value = result }, fail) } catch (error) { fail(error) }
  })
}

function readSnapshot(tx: IDBTransaction, value: SavedPineRun, done: (value: SavedPineRun) => void) {
  const { counts, ...snapshot } = value
  if (!counts) { done(snapshot); return }
  snapshot.result = { ...value.result }
  for (const kind of Object.keys(counts)) snapshot.result[kind] = []
  const cursor = tx.objectStore(ROWS).openCursor(runRange(value.run.id))
  cursor.onsuccess = () => {
    const row = cursor.result
    if (!row) { done(snapshot); return }
    const [, kind, index] = row.key as [string, string, number]
    snapshot.result![kind][index] = row.value
    row.continue()
  }
}

export function createBrowserPineStore(database: () => Promise<IDBDatabase>) {
  return {
    async get(id: string): Promise<SavedPineRun | undefined> {
      return transact(await database(), [RUNS], 'readonly', (tx, done) => {
        const request = tx.objectStore(RUNS).get(id)
        request.onsuccess = () => done(request.result)
      })
    },
    async list(): Promise<SavedPineRun[]> {
      return transact(await database(), [RUNS], 'readonly', (tx, done) => {
        const request = tx.objectStore(RUNS).getAll()
        request.onsuccess = () => done(request.result)
      })
    },
    async pending(): Promise<SavedPineRun[]> {
      return transact(await database(), [RUNS], 'readonly', (tx, done) => {
        const rows: SavedPineRun[] = []
        for (const status of ['queued', 'loading', 'running']) {
          const request = tx.objectStore(RUNS).index('status').getAll(status)
          request.onsuccess = () => rows.push(...request.result)
        }
        done(rows)
      })
    },
    async page(options: PineHistoryQuery = {}): Promise<PineRunPage> {
      const offset = Math.max(0, Math.trunc(options.offset ?? 0)), limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 20)))
      return transact<PineRunPage>(await database(), [RUNS, HISTORY], 'readonly', (tx, done) => {
        const query = options.query?.trim().toLocaleLowerCase() ?? ''
        const runs = tx.objectStore(RUNS), items: PineRun[] = []
        const page = { items, total: 0, offset, limit }
        done(page)
        if (!query && !options.status && !options.symbol) {
          const index = runs.index('created')
          const count = index.count()
          count.onsuccess = () => {
            page.total = count.result
            if (offset >= page.total) return
            const request = index.openCursor(undefined, 'prev')
            let skip = offset
            request.onsuccess = () => {
              const row = request.result
              if (!row) return
              if (skip) { row.advance(skip); skip = 0; return }
              items.push(row.value.run)
              if (items.length < limit) row.continue()
            }
          }
          return
        }
        // getAllKeys avoids deserializing thousands of IDB values. The first
        // two fields preserve the created index's timestamp and id tie-break.
        const request = tx.objectStore(HISTORY).getAllKeys()
        request.onsuccess = () => {
          const rows = request.result as ReturnType<typeof historyKey>[]
          for (let i = rows.length - 1; i >= 0; i--) {
            const [, id, status, symbol, name] = rows[i]!
            if ((options.status && status !== options.status) || (options.symbol && symbol !== options.symbol)) continue
            if (query && !name.toLocaleLowerCase().includes(query) && !symbol.toLocaleLowerCase().includes(query)) continue
            const position = page.total++ - offset
            if (position < 0 || position >= limit) continue
            const run = runs.get(id)
            run.onsuccess = () => { items[position] = run.result.run }
          }
        }
      })
    },
    async remove(ids: string[]): Promise<number> {
      return transact(await database(), PINE_STORES, 'readwrite', (tx, done, fail) => {
        const store = tx.objectStore(RUNS)
        let removed = 0
        done(0)
        for (const id of new Set(ids)) {
          const request = store.get(id)
          request.onsuccess = () => {
            const value = request.result as SavedPineRun | undefined
            if (!value) return
            if (['queued', 'loading', 'running'].includes(value.run.status)) {
              fail(new Error('Stop the backtest and wait for it to finish before deleting')); return
            }
            tx.objectStore(ROWS).delete(runRange(id)); store.delete(id); tx.objectStore(HISTORY).delete(historyKey(value.run)); done(++removed)
          }
        }
      })
    },
    async update(id: string, change: (previous: SavedPineRun | undefined) => SavedPineRun, result?: Record<string, any>) {
      return transact<SavedPineRun>(await database(), PINE_STORES, 'readwrite', (tx, done, fail) => {
        const request = tx.objectStore(RUNS).get(id)
        request.onsuccess = () => {
          try {
            const previous = request.result as SavedPineRun | undefined
            const priorKey = previous && historyKey(previous.run)
            const next = change(previous)
            if (priorKey && next !== previous && indexedDB.cmp(priorKey, historyKey(next.run)) !== 0) {
              tx.objectStore(HISTORY).delete(priorKey)
            }
            // A terminal-state rejection must not replace its report either.
            done(next === previous ? next : writeRun(tx, id, next, result))
          } catch (error) { fail(error) }
        }
      })
    },
    async records(id: string, kind: string, offset = 0, limit = 200, sampled = false): Promise<PineRecords> {
      offset = Math.max(0, Math.trunc(offset)); limit = Math.max(1, Math.trunc(limit))
      return transact(await database(), [RUNS, ROWS], 'readonly', (tx, done, fail) => {
        const request = tx.objectStore(RUNS).get(id)
        request.onsuccess = () => {
          if (!request.result) { fail(new Error('Backtest does not exist in this browser')); return }
          const total = request.result.counts?.[kind] ?? 0
          const items: Record<string, any>[] = []
          if (!total || offset >= total) { done({ items, total, offset }); return }
          const rows = tx.objectStore(ROWS)
          if (sampled && total > limit) {
            for (let index = 0; index < limit; index++) {
              const position = limit === 1 ? 0 : Math.round(index * (total - 1) / (limit - 1))
              const row = rows.get([id, kind, position])
              row.onsuccess = () => { items[index] = row.result }
            }
            done({ items, total, offset })
          } else {
            const cursor = rows.openCursor(rowRange(id, kind, offset))
            cursor.onsuccess = () => {
              const row = cursor.result
              if (row) items.push(row.value)
              if (row && items.length < limit) row.continue()
              else done({ items, total, offset })
            }
          }
        }
      })
    },
    async snapshot(): Promise<Record<string, unknown>> {
      return transact(await database(), [RUNS, ROWS], 'readonly', (tx, done) => {
        const snapshots: Record<string, unknown> = {}
        const request = tx.objectStore(RUNS).openCursor()
        request.onsuccess = () => {
          const row = request.result
          if (!row) { done(snapshots); return }
          readSnapshot(tx, row.value, snapshot => {
            snapshots['pine-run:' + snapshot.run.id] = snapshot
            row.continue()
          })
        }
      })
    },
    async restore(value: SavedPineRun) {
      return transact<void>(await database(), PINE_STORES, 'readwrite', (tx, done, fail) => {
        restorePineRun(tx, value).then(done, fail)
      })
    },
  }
}

export function restorePineRun(tx: IDBTransaction, value: SavedPineRun): Promise<void> {
  return new Promise((resolve, reject) => {
    const incoming = structuredClone(value)
    incoming.run = migrateProgress(incoming.run)
    if (['queued', 'loading', 'running'].includes(incoming.run.status)) incoming.run.status = 'interrupted'
    const request = tx.objectStore(RUNS).get(incoming.run.id)
    const save = (previous?: SavedPineRun) => {
      try {
        if (previous && sameStoredValue(previous, incoming)) { resolve(); return }
        if (previous) incoming.run.id = crypto.randomUUID()
        writeRun(tx, incoming.run.id, { run: incoming.run }, incoming.result)
        resolve()
      } catch (error) { reject(error) }
    }
    request.onsuccess = () => {
      if (request.result) readSnapshot(tx, request.result, save)
      else save()
    }
    request.onerror = () => reject(request.error)
  })
}
