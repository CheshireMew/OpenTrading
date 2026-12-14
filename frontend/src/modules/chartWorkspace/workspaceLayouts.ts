import { ref } from 'vue'
import { chartApi, type WorkspaceDocument } from './api'
import { deleteDraft, readDraft, writeDraft } from './drafts'
import { migrateWorkspaceState } from './legacyState'
import { mergeLayout, sameLayout } from './layoutMerge'
import { cw } from './locale'

type LayoutData = Record<string, any>
type LayoutDraft = { version: number; base?: LayoutData; data: LayoutData; pending: boolean }
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const isConflict = (error: unknown) => typeof error === 'object' && error !== null && 'status' in error && error.status === 409

export function createWorkspaceLayouts(deps: {
  snapshot: () => LayoutData | undefined
  apply: (data: LayoutData) => void
  requestName: (title: string, value: string) => Promise<string | null>
  onError: (error: unknown) => void
}) {
  const layouts = ref<WorkspaceDocument[]>([]), layoutId = ref('default'), saveStatus = ref('saved')
  const managing = ref(false)
  let restoring = false, disposed = false, ready = false, selectionEpoch = 0
  let writes = Promise.resolve()
  const pending = new Map<string, LayoutData>(), observed = new Map<string, LayoutData>()
  const bases = new Map<string, WorkspaceDocument | undefined>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  let viewportTimer: ReturnType<typeof setTimeout> | undefined
  const document = (id: string) => layouts.value.find(item => item.id === id)
  const baseDocument = (id: string) => bases.has(id) ? bases.get(id) : document(id)
  function remember(saved: WorkspaceDocument) { layouts.value = [saved, ...layouts.value.filter(item => item.id !== saved.id)] }
  function restore(data: LayoutData) {
    restoring = true
    try {
      deps.apply(copy(migrateWorkspaceState(data)))
      observed.set(layoutId.value, copy(deps.snapshot() ?? data))
    } finally { restoring = false }
  }
  function draft(id: string, data: LayoutData, unsaved: boolean) {
    const base = baseDocument(id)
    return writeDraft('layout:' + id, { version: base?.version ?? 0, base: base?.data ?? {}, data, pending: unsaved })
  }
  function schedule(id: string, delay = 700) {
    clearTimeout(timers.get(id))
    if (!disposed) timers.set(id, setTimeout(() => { timers.delete(id); void enqueue(id) }, delay))
  }
  function capture() {
    if (!ready || restoring || disposed) return
    clearTimeout(viewportTimer)
    viewportTimer = undefined
    const data = deps.snapshot(), id = layoutId.value
    if (!data) return
    const snapshot = copy(data)
    if (sameLayout(snapshot, observed.get(id))) return
    observed.set(id, snapshot)
    if (!pending.has(id)) bases.set(id, document(id))
    pending.set(id, snapshot)
    saveStatus.value = 'saving'
    void draft(id, snapshot, true).catch(deps.onError)
  }
  function dirty() { capture(); if (pending.has(layoutId.value)) schedule(layoutId.value) }
  // A pan or price-scale drag can fire on every frame. Serializing the entire
  // workspace (including Pine sources) and writing a local draft must wait
  // until the gesture settles. Edits, saveNow and disposal still capture now.
  function viewportDirty() {
    if (!ready || restoring || disposed) return
    clearTimeout(viewportTimer)
    viewportTimer = setTimeout(dirty, 160)
  }
  function finishViewport() {
    if (viewportTimer !== undefined) dirty()
  }
  async function flush(id: string) {
    // Vela debounces state:changed. Read the live chart before a queued write
    // so an indicator closed during that gap cannot be saved as still open.
    if (layoutId.value === id) capture()
    const captured = pending.get(id)
    if (!captured) return
    let data = captured, previous = baseDocument(id)
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const saved = previous && sameLayout(data, previous.data) ? previous : await chartApi.save('layouts', id, {
            name: previous?.name ?? cw('defaultLayout'), data, expected_version: previous?.version ?? 0,
          })
          // A second edit may happen while storage is writing, before its SDK
          // notification. Merge that live edit rather than restoring the old reply.
          if (layoutId.value === id) capture()
          // Keep edits made during the request, together with any remote fields
          // merged by the conflict retry. Never acknowledge a newer local edit.
          const latest = mergeLayout(captured, pending.get(id) ?? captured, saved.data)
          remember(saved)
          if (sameLayout(latest, saved.data)) { pending.delete(id); bases.delete(id) }
          else { pending.set(id, latest); bases.set(id, saved) }
          const visible = deps.snapshot()
          if (!disposed && layoutId.value === id && visible && !sameLayout(latest, copy(visible))) restore(latest)
          await draft(id, latest, pending.has(id))
          if (!disposed && layoutId.value === id) saveStatus.value = pending.has(id) ? 'saving' : 'saved'
          if (pending.has(id)) schedule(id)
          return
        } catch (error) {
          if (!isConflict(error)) throw error
          const latest = await chartApi.document('layouts', id)
          data = mergeLayout(previous?.data ?? {}, data, latest.data)
          previous = latest
        }
      }
      // Another active window may win more than once. Retain the draft and
      // retry quietly, without refreshing or interrupting the current chart.
      schedule(id, 1500)
    } catch (error) {
      if (!disposed) { if (layoutId.value === id) saveStatus.value = 'unsaved'; deps.onError(error) }
    }
  }
  function enqueue(id: string) {
    clearTimeout(timers.get(id)); timers.delete(id)
    const operation = writes.then(() => flush(id))
    writes = operation
    return operation
  }
  async function saveNow(create=false) {
    if (!ready || restoring || disposed) return
    capture()
    if(create&&!document(layoutId.value)&&!pending.has(layoutId.value)){
      const data=deps.snapshot()
      if(data){pending.set(layoutId.value,copy(data));bases.set(layoutId.value,undefined);saveStatus.value='saving';await draft(layoutId.value,data,true).catch(deps.onError)}
    }
    await enqueue(layoutId.value)
  }
  async function switchLayout(id: string) {
    const epoch = ++selectionEpoch
    await saveNow()
    try {
      const documents = await chartApi.documents('layouts'), selected = documents.find(item => item.id === id)
      if (!selected || disposed || epoch !== selectionEpoch) return
      finishViewport()
      const local = pending.get(id)
      const merged = local ? mergeLayout(baseDocument(id)?.data ?? {}, local, selected.data) : selected.data
      layouts.value = documents
      layoutId.value = id
      restore(merged)
      if (local) { pending.set(id, merged); bases.set(id, selected); schedule(id) }
      saveStatus.value = local ? 'saving' : 'saved'
      await writeDraft('last-layout', id)
    } catch (error) { if (!disposed && epoch === selectionEpoch) deps.onError(error) }
  }
  async function saveAsLayout(givenName?: string | Event) {
    const epoch = selectionEpoch
    await saveNow()
    const name = typeof givenName === 'string' ? givenName : await deps.requestName(cw('layoutName'), cw('myLayout'))
    if (!name || disposed || epoch !== selectionEpoch) return
    const data = deps.snapshot()
    if (!data) return
    try {
      const saved = await chartApi.save('layouts', crypto.randomUUID(), { name, data, expected_version: 0 })
      if (disposed) return
      remember(saved)
      if (epoch !== selectionEpoch) return
      finishViewport()
      layoutId.value = saved.id
      observed.set(saved.id, copy(data))
      await writeDraft('last-layout', saved.id)
      saveStatus.value = 'saved'
    } catch (error) { if (!disposed) deps.onError(error) }
  }
  async function initialize(documents: WorkspaceDocument[]) {
    ready = false
    layouts.value = documents
    const last = await readDraft<string>('last-layout')
    if (disposed) return
    const selected = layouts.value.find(item => item.id === last) ?? layouts.value[0]
    layoutId.value = selected?.id ?? 'default'
    const id = layoutId.value, local = await readDraft<LayoutDraft>('layout:' + id)
    if (disposed) return
    let data = selected?.data
    if (local?.pending) {
      const base = local.base ?? (local.version === selected?.version ? selected.data : local.version > 0
        ? (await chartApi.document('layouts', id, local.version)).data : {})
      if (disposed) return
      data = mergeLayout(base, local.data, data ?? {})
    }
    if (data) restore(data)
    else observed.set(id, copy(deps.snapshot() ?? {}))
    // A first launch/import can select a fallback without switchLayout(). That
    // selection must survive other layouts being updated before the next launch.
    await writeDraft('last-layout', id)
    if (disposed) return
    ready = true
    if (local?.pending && data) {
      pending.set(id, copy(data))
      bases.set(id, selected)
      saveStatus.value = 'saving'
      await enqueue(id)
    }
  }
  async function renameLayout() {
    const id=layoutId.value,current=document(id)
    if(!current||managing.value)return
    const name=await deps.requestName(cw('layoutName'),current.name)
    if(!name||disposed)return
    managing.value=true
    try{
      await saveNow()
      const operation=writes.then(async()=>{
        const latest=document(id)!
        const saved=await chartApi.save('layouts',id,{name,data:latest.data,expected_version:latest.version})
        remember(saved);if(pending.has(id))bases.set(id,saved)
      })
      writes=operation.catch(deps.onError);await writes
    }finally{managing.value=false}
  }
  async function deleteLayout() {
    const id=layoutId.value
    if(!document(id)||managing.value)return
    managing.value=true
    try{
      await saveNow()
      const operation=writes.then(async()=>{
        const current=document(id)!
        await chartApi.remove('layouts',id,current.version)
        clearTimeout(timers.get(id));timers.delete(id);pending.delete(id);bases.delete(id);observed.delete(id)
        await deleteDraft('layout:'+id)
        layouts.value=layouts.value.filter(item=>item.id!==id)
        if(layoutId.value!==id)return
        selectionEpoch++
        const next=layouts.value[0]
        layoutId.value=next?.id??crypto.randomUUID()
        if(next)restore(next.data)
        else observed.set(layoutId.value,copy(deps.snapshot()??{}))
        await writeDraft('last-layout',layoutId.value)
        saveStatus.value=next?'saved':'unsaved'
      })
      writes=operation.catch(deps.onError);await writes
    }finally{managing.value=false}
  }
  function retryPending() { for (const id of pending.keys()) void enqueue(id) }
  async function refreshSynced(){
    if(disposed||!ready)return
    await saveNow()
    const incoming=await chartApi.documents('layouts')
    if(disposed)return
    finishViewport()
    const id=layoutId.value,selected=incoming.find(item=>item.id===id),local=pending.get(id),previous=document(id)
    layouts.value=incoming
    if(selected){
      const data=local?mergeLayout(baseDocument(id)?.data??{},local,selected.data):selected.data
      if(local){pending.set(id,copy(data));bases.set(id,selected);schedule(id)}
      if(!sameLayout(copy(deps.snapshot()??{}),data))restore(data)
      saveStatus.value=local?'saving':'saved';return
    }
    clearTimeout(timers.get(id));timers.delete(id);pending.delete(id);bases.delete(id);observed.delete(id)
    if(local){
      const saved=await chartApi.save('layouts',crypto.randomUUID(),{name:cw('syncConflictCopy',{name:previous?.name??cw('myLayout')}).slice(0,160),data:local,expected_version:0})
      if(disposed)return
      remember(saved);layoutId.value=saved.id;restore(saved.data);saveStatus.value='saved'
    }else{
      const next=incoming[0];layoutId.value=next?.id??crypto.randomUUID()
      if(next)restore(next.data);else observed.set(layoutId.value,copy(deps.snapshot()??{}))
      saveStatus.value=next?'saved':'unsaved'
    }
    await writeDraft('last-layout',layoutId.value)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', retryPending)
    window.addEventListener('focus', retryPending)
  }
  function dispose() {
    if (disposed) return
    capture()
    disposed = true; selectionEpoch++
    for (const timer of timers.values()) clearTimeout(timer)
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', retryPending)
      window.removeEventListener('focus', retryPending)
    }
    // Only flush actual edits. Merely closing an idle window must not create a
    // new revision or overwrite another window's more recent preferences.
    for (const id of pending.keys()) void enqueue(id)
  }
  return { layouts, layoutId, saveStatus, managing, renameLayout, deleteLayout, dirty, viewportDirty, saveNow, saveAsLayout, switchLayout, initialize, refreshSynced, dispose }
}
