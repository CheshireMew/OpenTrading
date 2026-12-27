import { computed, ref, watch, type Ref } from 'vue'
import { chartApi, type ChartQuote, type WorkspaceDocument } from './api'
import { deleteDraft, readDraft, writeDraft } from './drafts'
import { cw } from './locale'
import { watchlistSettings, WATCH_FLAGS, type WatchSort, type WatchColumn } from './watchlistModel'

const createWatchlistState = () => ({
  watchlists: ref<WorkspaceDocument[]>([]),
  selectedId: ref<string | null>(null),
  pendingWatch: ref<string[]>([]),
  saving: ref(new Map<string, number>()),
  quotes: ref<Record<string, ChartQuote>>({}),
  saveQueue: Promise.resolve(),
})

const sharedState = createWatchlistState()

export function createWorkspaceWatchlists(deps: {
  activeSymbolId: Readonly<Ref<string>>
  requestName: (title: string, value: string) => Promise<string | null>
  onError: (error: unknown) => void
}, state = createWatchlistState()) {
  const { watchlists, selectedId, pendingWatch, quotes } = state
  const watchlistId = computed({
    get: () => selectedId.value ?? watchlists.value[0]?.id ?? 'default',
    set: (id: string) => { selectedId.value = id },
  })
  const dragIndex = ref(-1)
  const managing = ref(false)
  const watchlist = computed(() => watchlists.value.find(list => list.id === watchlistId.value))
  const watchSymbols = computed(() => (watchlist.value?.data.symbols as string[] | undefined) ?? [])
  let disposed = false, paused = false, quoteEpoch = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let quoteRequest: AbortController | undefined
  async function refreshQuotes() {
    clearTimeout(timer)
    quoteRequest?.abort()
    if (disposed || paused) return
    const request = new AbortController()
    quoteRequest = request
    const epoch = ++quoteEpoch, keys = [...new Set([...watchSymbols.value, deps.activeSymbolId.value])]
    try {
      for (let i = 0; i < keys.length; i += 100) {
        const data = await chartApi.quotes(keys.slice(i, i + 100), request.signal)
        if (disposed || paused || epoch !== quoteEpoch) return
        for (const quote of data) {
          const current = quotes.value[quote.id]
          if (current?.price != null && (quote.error || quote.price == null)) {
            quotes.value[quote.id] = { ...current, error: quote.error ?? current.error }
            continue
          }
          if (!current || !(current.updated_at > quote.updated_at)) quotes.value[quote.id] = quote
        }
      }
    } catch (error) { if (!request.signal.aborted && !disposed && !paused && epoch === quoteEpoch) deps.onError(error) }
    finally {
      if (quoteRequest === request) quoteRequest = undefined
      if (!disposed && !paused && epoch === quoteEpoch) timer = setTimeout(refreshQuotes, 5000)
    }
  }
  function receiveQuote(id: string, quote: { price: number; observedAt: number }) {
    if (disposed || paused || !Number.isFinite(quote.price) || !Number.isFinite(quote.observedAt)) return
    if (id !== deps.activeSymbolId.value && !watchSymbols.value.includes(id)) return
    const current = quotes.value[id]
    if (current && current.updated_at > quote.observedAt) return
    const basis = current?.price != null && current.change != null ? current.price - current.change : undefined
    quotes.value[id] = { ...current, id, price: quote.price, updated_at: quote.observedAt, error: null,
      ...(basis !== undefined && basis > 0 ? { change: quote.price - basis, change_pct: (quote.price / basis - 1) * 100 } : {}) }
  }
  async function persistWatch(items: string[], patch: Record<string, unknown> = {}) {
    const list = watchlist.value
    if (!list || disposed || managing.value) return
    list.data = { ...list.data, ...patch, symbols: [...new Set(items)] }
    for (const field of ['symbolGroups','flags']) if (list.data[field])
      list.data[field] = Object.fromEntries(Object.entries(list.data[field] as Record<string,string>).filter(([id]) => items.includes(id)))
    pendingWatch.value = [...new Set([...pendingWatch.value, list.id])]
    const data = { ...list.data }
    const saving = state.saving.value
    saving.set(list.id, (saving.get(list.id) ?? 0) + 1)
    const operation = state.saveQueue.then(async () => {
      await writeDraft('watch:' + list.id, { version: list.version, data, pending: true })
      try {
        const saved = await chartApi.save('watchlists', list.id, { name: list.name, data, expected_version: list.version })
        list.version = saved.version
        const pending = JSON.stringify(data) !== JSON.stringify(list.data)
        await writeDraft('watch:' + list.id, { version: list.version, data: list.data, pending })
        if (!pending) pendingWatch.value = pendingWatch.value.filter(id => id !== list.id)
        if (!disposed) void refreshQuotes()
      } catch (error) { if (!disposed) deps.onError(error) }
    })
    state.saveQueue = operation.catch(deps.onError)
    try { await state.saveQueue } finally {
      const remaining = (saving.get(list.id) ?? 1) - 1
      if (remaining) saving.set(list.id, remaining)
      else saving.delete(list.id)
    }
  }
  const removeWatch = (id: string) => void persistWatch(watchSymbols.value.filter(key => key !== id))
  function moveWatch(index: number, groupId?: string) {
    if (dragIndex.value < 0) return
    const list = [...watchSymbols.value], item = list.splice(dragIndex.value, 1)[0]
    if (item) list.splice(index, 0, item)
    dragIndex.value = -1
    const settings = watchlistSettings(watchlist.value?.data)
    const symbolGroups = { ...settings.symbolGroups }
    if (item && groupId !== undefined) { if (groupId) symbolGroups[item] = groupId; else delete symbolGroups[item] }
    void persistWatch(list, { sort: null, ...(groupId !== undefined ? {symbolGroups} : {}) })
  }
  const settings = computed(() => watchlistSettings(watchlist.value?.data))
  const patchWatch = (patch: Record<string, unknown>) => persistWatch(watchSymbols.value, patch)
  const setSort = (sort: WatchSort) => patchWatch({ sort })
  const setColumns = (columns: WatchColumn[]) => patchWatch({ columns })
  async function addGroup() {
    const list = watchlist.value
    if (!list) return
    const name = await deps.requestName(cw('watchGroupName'), '')
    if (name?.trim() && watchlist.value === list) await patchWatch({ groups: [...settings.value.groups, { id: crypto.randomUUID(), name: name.trim() }] })
  }
  async function renameGroup(id: string) {
    const list = watchlist.value, group = settings.value.groups.find(item => item.id === id)
    if (!list || !group) return
    const name = await deps.requestName(cw('watchGroupName'), group.name)
    if (name?.trim() && watchlist.value === list) await patchWatch({ groups: settings.value.groups.map(item => item.id === id ? { ...item, name: name.trim() } : item) })
  }
  async function removeGroup(id: string) {
    const current = settings.value
    await patchWatch({ groups: current.groups.filter(item => item.id !== id), symbolGroups: Object.fromEntries(Object.entries(current.symbolGroups).filter(([, value]) => value !== id)) })
  }
  async function assignGroup(symbol: string, groupId: string) {
    if (!watchSymbols.value.includes(symbol) || groupId && !settings.value.groups.some(group => group.id === groupId)) return
    const symbolGroups = { ...settings.value.symbolGroups }
    if (groupId) symbolGroups[symbol] = groupId; else delete symbolGroups[symbol]
    await patchWatch({ symbolGroups })
  }
  async function cycleFlag(symbol: string) {
    const flags = { ...settings.value.flags }, next = WATCH_FLAGS[(WATCH_FLAGS.indexOf(flags[symbol] ?? '') + 1) % WATCH_FLAGS.length]!
    if (next) flags[symbol] = next; else delete flags[symbol]
    await patchWatch({ flags })
  }
  async function createList(name: string, data: Record<string, unknown>) {
    if (disposed) return
    const snapshot = JSON.parse(JSON.stringify(data))
    const operation = state.saveQueue.then(async () => {
      if (disposed) return
      const list = await chartApi.save('watchlists', crypto.randomUUID(), { name, data: snapshot, expected_version: 0 })
      watchlists.value.push(list)
      if (!disposed) watchlistId.value = list.id
    })
    state.saveQueue = operation.catch(deps.onError)
    await operation
  }
  async function copyWatchlist() {
    const list = watchlist.value
    if (!list) return
    const data = JSON.parse(JSON.stringify(list.data)), name = await deps.requestName(cw('watchlistName'), list.name + ' ' + cw('watchCopySuffix'))
    if (name?.trim()) await createList(name.trim(), data)
  }
  async function newWatchlist() {
    const name = await deps.requestName(cw('watchlistName'), cw('newWatchlist'))
    if (!name || disposed) return
    const operation = state.saveQueue.then(async () => {
      const list = await chartApi.save('watchlists', crypto.randomUUID(), { name, data: { symbols: [] }, expected_version: 0 })
      watchlists.value.push(list)
      if (!disposed) watchlistId.value = list.id
    })
    state.saveQueue = operation.catch(error => { if (!disposed) deps.onError(error) })
    await state.saveQueue
  }
  async function renameWatchlist() {
    const list = watchlist.value
    if (!list) return
    const name = await deps.requestName(cw('watchlistName'), list.name)
    if (!name || disposed) return
    // Use the same queue as content saves so both observe the latest version.
    const operation = state.saveQueue.then(async () => {
      const saved = await chartApi.save('watchlists', list.id, { name, data: list.data, expected_version: list.version })
      list.name = saved.name
      list.version = saved.version
    })
    state.saveQueue = operation.catch(deps.onError)
    await state.saveQueue
  }
  async function deleteWatchlist() {
    const list=watchlist.value
    if(!list||managing.value)return
    managing.value=true
    const operation=state.saveQueue.then(async()=>{
      await chartApi.remove('watchlists',list.id,list.version)
      await deleteDraft('watch:'+list.id)
      watchlists.value=watchlists.value.filter(item=>item.id!==list.id)
      pendingWatch.value=pendingWatch.value.filter(id=>id!==list.id)
      if(selectedId.value===list.id||!watchlists.value.some(item=>item.id===watchlistId.value))selectedId.value=watchlists.value[0]?.id??null
      void refreshQuotes()
    })
    state.saveQueue=operation.catch(deps.onError)
    try{await state.saveQueue}finally{managing.value=false}
  }
  async function initialize(lists: WorkspaceDocument[], queue = state.saveQueue) {
    if (disposed) return false
    const pending: string[] = []
    let conflict = false
    for (const list of lists) {
      const draft = await readDraft<{ version: number; data: Record<string, unknown>; pending: boolean }>('watch:' + list.id)
      if (disposed || queue !== state.saveQueue) return false
      if (!draft?.pending) continue
      if (draft.version === list.version) { list.data = draft.data; pending.push(list.id) }
      else conflict = true
    }
    watchlists.value = lists
    pendingWatch.value = pending
    if (selectedId.value && !lists.some(list => list.id === selectedId.value)) selectedId.value = null
    if (conflict) deps.onError(new Error(cw('watchConflict')))
    return true
  }
  async function loadWatchlists() {
    // A route change can happen before a queued write reaches the server.
    while (!disposed) {
      const queue = state.saveQueue
      await queue
      if (disposed) return
      const lists = await chartApi.documents('watchlists')
      if (queue === state.saveQueue && await initialize(lists, queue)) return
    }
  }
  function restoreSelection(id: string, preserveCurrent = false) {
    if (preserveCurrent && selectedId.value !== null) return
    if (watchlists.value.some(list => list.id === id)) selectedId.value = id
  }
  const stopWatch = watch(watchlistId, () => void refreshQuotes())
  function pause() { paused = true; quoteEpoch++; clearTimeout(timer); quoteRequest?.abort() }
  function resume() { if (!disposed && paused) { paused = false; void refreshQuotes() } }
  function dispose() { disposed = true; quoteEpoch++; clearTimeout(timer); quoteRequest?.abort(); stopWatch() }
  return { watchlists, watchlistId, selectedId, watchlist, watchSymbols, pendingWatch, saving: state.saving, quotes, dragIndex, managing, deleteWatchlist,
    settings, setSort, setColumns, addGroup, renameGroup, removeGroup, assignGroup, cycleFlag, createList, copyWatchlist,
    persistWatch, removeWatch, moveWatch, newWatchlist, renameWatchlist, refreshQuotes, receiveQuote, initialize, loadWatchlists, restoreSelection, pause, resume, dispose }
}

export const createSharedWorkspaceWatchlists = (deps: Parameters<typeof createWorkspaceWatchlists>[0]) =>
  createWorkspaceWatchlists(deps, sharedState)

export type WorkspaceWatchlists = ReturnType<typeof createWorkspaceWatchlists>
