import { onBeforeUnmount, onMounted } from 'vue'
import { chartApi } from './api'
import type { PineDocuments } from './pineDocuments'
import type { WorkspaceWatchlists } from './workspaceWatchlists'
import type { createWorkspaceLayouts } from './workspaceLayouts'

export function useWorkspaceDocumentSync(layoutsController: ReturnType<typeof createWorkspaceLayouts>,
    listsController: WorkspaceWatchlists, documents: PineDocuments, initializing: () => boolean,
    fail: (cause: unknown) => void) {
  let disposed = false
  let syncReloadPending=false,syncReload:Promise<void>|undefined
  function flushForSync(event:Event){
    const detail=(event as CustomEvent).detail
    detail?.waitUntil(Promise.all([layoutsController.saveNow(),documents.flushDraft()]))
  }
  function refreshSyncedDocuments(){
    if(syncReload||disposed||initializing())return
    syncReload=(async()=>{
      while(syncReloadPending&&!disposed){
        syncReloadPending=false
        await listsController.loadWatchlists()
        if(disposed)return
        await layoutsController.refreshSynced()
        if(disposed)return
        await documents.refreshSynced(await chartApi.documents('scripts'))
      }
    })().catch(fail).finally(()=>{syncReload=undefined})
  }
  function receivedSync(event:Event){
    if(!(event as CustomEvent).detail?.keys?.some((key:string)=>key.startsWith('doc/')))return
    syncReloadPending=true;refreshSyncedDocuments()
  }
  function flushWorkspace() { void layoutsController.saveNow(); void documents.flushDraft().catch(fail) }
  onMounted(() => {
    window.addEventListener('pagehide', flushWorkspace)
    window.addEventListener('opentrading:sync-flush', flushForSync)
    window.addEventListener('opentrading:personal-sync', receivedSync)
  })
  onBeforeUnmount(() => {
    disposed = true
    window.removeEventListener('opentrading:sync-flush', flushForSync)
    window.removeEventListener('opentrading:personal-sync', receivedSync)
    window.removeEventListener('pagehide', flushWorkspace)
  })
  return { flushWorkspace, refreshSyncedDocuments }
}
