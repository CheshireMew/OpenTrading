import type { PineRun, PineRecords, PineRunPage } from '@/modules/chartWorkspace/generatedContracts'
import { browserStorageError, sameStoredValue } from './browserPersistence'

const HISTORY = 'pine-history'
export const PINE_STORES = ['pine-runs', 'pine-rows', HISTORY, 'metadata']
const SEARCH_REVISION = 'pine-history-revision'
const invalidated = new WeakSet<IDBTransaction>()
function invalidateSearch(tx: IDBTransaction) {
  if (invalidated.has(tx)) return
  invalidated.add(tx)
  tx.objectStore('metadata').put(crypto.randomUUID(), SEARCH_REVISION)
}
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
  // Batch only the metadata store. Backtest result rows live separately.
  const runs = tx.objectStore(RUNS)
  function backfillBatch(after?: string) {
    const request = runs.getAll(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true), 128)
    request.onsuccess = () => {
      const rows = request.result as SavedPineRun[]
      for (const row of rows) history.put(1, historyKey(row.run))
      if (rows.length === 128) backfillBatch(rows[127]!.run.id)
    }
  }
  backfillBatch()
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
  invalidateSearch(tx)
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

// Keep one filter's matching IDs, never the full script or report. A large
// result retains only block counts so deep pages can seek to their own block.
const BLOCK_SIZE = 2048
type SearchBlock = { start?: IDBValidKey; count: number; ids?: string[] }
type SearchResult = { db: IDBDatabase; key: string; total: number; blocks: SearchBlock[] }

export function createBrowserPineStore(database: () => Promise<IDBDatabase>) {
  let lastSearch: SearchResult | undefined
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
      return transact<PineRunPage>(await database(), [RUNS, HISTORY, 'metadata'], 'readonly', (tx, done) => {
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
        const history = tx.objectStore(HISTORY)
        const revision = tx.objectStore('metadata').get(SEARCH_REVISION)
        const range = (start?: IDBValidKey) => start === undefined ? undefined : IDBKeyRange.lowerBound(start, true)
        const matches = (keys: IDBValidKey[]) => {
          const ids: string[] = []
          for (const row of keys as ReturnType<typeof historyKey>[]) {
            const [, id, status, symbol, name] = row
            if (options.status && status !== options.status || options.symbol && symbol !== options.symbol) continue
            if (query && !name.toLocaleLowerCase().includes(query) && !symbol.toLocaleLowerCase().includes(query)) continue
            ids.push(id)
          }
          return ids
        }
        function readPage(result: SearchResult) {
          page.total = result.total
          let end = result.total
          for (const block of result.blocks) {
            const first = end - block.count
            end = first
            if (first >= offset + limit || first + block.count <= offset) continue
            const read = (ids: string[]) => {
              for (let i = Math.max(0, offset - first); i < Math.min(ids.length, offset + limit - first); i++) {
                const run = runs.get(ids[ids.length - 1 - i]!)
                run.onsuccess = () => { items[first + i - offset] = run.result.run }
              }
            }
            if (block.ids) read(block.ids)
            else {
              const request = history.getAllKeys(range(block.start), BLOCK_SIZE)
              request.onsuccess = () => read(matches(request.result))
            }
          }
        }
        revision.onsuccess = () => {
          const key = JSON.stringify([revision.result, query, options.status, options.symbol])
          if (lastSearch?.db === tx.db && lastSearch.key === key) { readPage(lastSearch); return }
          const result: SearchResult = { db: tx.db, key, blocks: [], total: 0 }
          let retained = 0
          function scan(start?: IDBValidKey) {
            const request = history.getAllKeys(range(start), BLOCK_SIZE)
            request.onsuccess = () => {
              const keys = request.result, ids = matches(keys)
              if (ids.length) {
                result.total += ids.length
                retained += ids.reduce((count, id) => count + id.length + 8, 0)
                result.blocks.push({ start, count: ids.length, ids: retained <= 512 * 1024 ? ids : undefined })
              }
              if (keys.length === BLOCK_SIZE) scan(keys[keys.length - 1])
              else {
                if (result.blocks.length <= 512) lastSearch = result
                readPage(result)
              }
            }
          }
          scan()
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
            invalidateSearch(tx)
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
