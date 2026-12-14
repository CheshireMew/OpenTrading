import type { WorkspaceDocument } from '../chartWorkspace/generatedContracts'

// Keep the last full block and the current block. A view-only change needs
// only the per-chart scale and viewport, referenced to one full revision.
const block = 16
const fields = ['opentrading.viewport', 'opentrading.priceScale']
const first = (version: number) => version - (version - 1) % block
function split(data: Record<string, any>) {
  if (!Array.isArray(data.state?.charts)) return
  const view: Record<string, unknown>[] = []
  const charts = data.state.charts.map((chart: any) => {
    const ext = { ...chart?.ext }, values: Record<string, unknown> = {}
    for (const key of fields) {
      if (key in ext) values[key] = ext[key]
      delete ext[key]
    }
    view.push(values)
    return chart?.ext ? { ...chart, ext } : chart
  })
  return { view, content: JSON.stringify({ ...data, state: { ...data.state, charts } }) }
}

export function saveLayoutRevision(tx: IDBTransaction, document: WorkspaceDocument, previous?: WorkspaceDocument) {
  const { id, version, updated_at } = document
  const store = tx.objectStore('revisions'), kind = 'layouts'
  const full = () => store.put({ kind, id, version, document })
  const current = first(version)
  const next = previous?.name === document.name && version !== current ? split(document.data) : undefined
  if (previous && next && next.content === split(previous.data)?.content) {
    const prior = store.get([kind, id, previous.version])
    prior.onsuccess = () => {
      if (!prior.result) { full(); return }
      store.put({kind, id, version, updated_at, view: next.view, base: prior.result.base ?? previous.version})
    }
  } else full()
  const end = current - block - 1
  if (end < 1) return
  const draft = tx.objectStore('drafts').get('layout:' + id)
  draft.onsuccess = () => {
    const pin = draft.result?.pending && draft.result.version > 0 ? first(draft.result.version) : undefined
    function trim(left: number, right: number) {
      if (left <= right) store.delete(IDBKeyRange.bound([kind,id,left],[kind,id,right]))
    }
    if (pin && pin <= end) { trim(1, pin - 1); trim(pin + block, end) }
    else trim(1, end)
  }
}

export function readLayoutRevision(tx: IDBTransaction, row: any, done: (doc?: WorkspaceDocument) => void) {
  const query = tx.objectStore('revisions').get(['layouts', row.id, row.base])
  query.onsuccess = () => {
    const base = query.result?.document
    if (!base) { done(); return }
    base.data.state.charts.forEach((chart: any, i: number) => {
      if (!chart?.ext) return
      for (const key of fields) delete chart.ext[key]
      Object.assign(chart.ext, row.view[i])
    })
    done({ ...base, version: row.version, updated_at: row.updated_at })
  }
}
