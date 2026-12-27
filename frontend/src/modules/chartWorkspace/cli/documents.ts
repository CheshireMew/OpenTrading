import { chartApi, browserWorkspaceDocuments, type WorkspaceDocument } from '../api'
import { readDraft } from '../drafts'
import { readPineMetadata } from '../pineEngine'
import { pineDeclarationKind, pineLibraryTitle } from '../pineLibrarySyntax.mjs'
import { pineLibraryCatalog } from '../pineLibraryCatalog'
import { current, ensure, type Controllers } from './types'

type Args = {id?:string; version?:number; name:string; previous:number; symbols:string[]; mode:string; source:string; dry_run?:boolean}
function safeToChange(ctx:Controllers, script:boolean, id:string) {
  current(ctx)
  if(script) {
    const editor=ctx.documents
    ensure(!editor.managing.value && !editor.scriptLoading.value &&
      !(editor.scriptId.value===id && (editor.scriptConflict.value || editor.scriptDirty.value)), 'Pending Pine edit','conflict')
  } else ensure(!ctx.lists.managing.value && !ctx.lists.pendingWatch.value.includes(id), 'Pending watchlist edit','conflict')
}
async function newData(ctx:Controllers,op:string,a:Args,prior:WorkspaceDocument|undefined,items:WorkspaceDocument[]) {
  if(op.endsWith('.restore')) {
    ensure(prior && a.previous<prior.version,'Specify a previous version')
    return browserWorkspaceDocuments.get(op==='pine.restore'?'scripts':'watchlists',prior.id,a.previous,false)
  }
  ensure(a.name?.trim() && a.name.length<=160,'Specify a name of up to 160 characters')
  if(op==='pine.save') {
    ensure(a.source?.trim() && !pineLibraryTitle(a.source),'Provide indicator or strategy code')
    const task=readPineMetadata(a.source,pineLibraryCatalog(items))
    try { await task.result } finally { task.cancel() }
    return {name:a.name,data:{...prior?.data,source:a.source,language:'pine',kind:pineDeclarationKind(a.source),library_id:undefined}}
  }
  ensure(op==='watchlist.put' && a.symbols.length && ['add','remove','replace'].includes(a.mode),'Invalid watchlist operation')
  ensure(prior || a.mode!=='remove','No watchlist selected')
  const prev=(prior?.data.symbols??[]) as string[]
  const symbols=[...new Set(a.mode==='remove'?prev.filter(s=>!a.symbols.includes(s)):a.mode==='add'?[...prev,...a.symbols]:a.symbols)]
  if(a.mode!=='remove') for(const id of a.symbols) {
    if(!ctx.chart.symbols.value.some(s=>s.id===id)) {
      const found=(await chartApi.symbols(id)).find(s=>s.id===id)
      ensure(found,'Unknown symbol '+id)
      if(!a.dry_run)ctx.chart.registerSymbols([found])
    }
  }
  const data:Record<string,unknown>={...prior?.data,symbols}
  for(const field of ['symbolGroups','flags'])if(data[field])
    data[field]=Object.fromEntries(Object.entries(data[field] as object).filter(([key])=>symbols.includes(key)))
  return {name:a.name,data}
}
export async function documentCommand(ctx:Controllers,op:string,a:Args) {
  const script=op.startsWith('pine.'), kind=script?'scripts':'watchlists'
  ensure(ctx.ready[kind], 'Retry loading '+kind+' in the chart tab', 'not_ready')
  const items=await chartApi.documents(kind)
  const view=({id,name,version,data,readonly}:WorkspaceDocument)=>({id,name,version,readonly,...(script?{kind:data.kind}:{data})})
  if(op==='pine.list'||op==='watchlist.list')return {items:items.map(view),selected:script?ctx.documents.scriptId.value:ctx.lists.watchlistId.value}
  const prior=items.find(doc=>doc.id===a.id)
  if(a.id)ensure(prior,'Document missing','not_found')
  if(op==='pine.read')return prior
  ensure(!prior?.readonly && (prior ? a.version===prior.version : !a.version),'Read current version before writing','conflict')
  const id=prior?.id??crypto.randomUUID()
  safeToChange(ctx,script,id)
  if(script && prior)ensure(!(await readDraft<{pending:boolean}>('script:'+id,'window'))?.pending,'Unsaved script draft','conflict')
  const remove=op==='pine.delete'||op==='watchlist.delete'
  if(remove)ensure(prior,'Document required')
  const changes=remove?undefined:await newData(ctx,op,a,prior,items)
  if(a.dry_run)return {dryRun:true,before:prior?view(prior):null,after:changes??null}
  safeToChange(ctx,script,id)
  let saved:WorkspaceDocument|undefined
  if(changes) saved=await chartApi.save(kind,id,{name:changes.name,data:changes.data,expected_version:prior?.version??0})
  else await chartApi.remove(kind,id,prior!.version)
  const actual=await chartApi.documents(kind), found=actual.find(d=>d.id===id)
  ensure(saved?found?.version===saved.version && JSON.stringify(found.data)===JSON.stringify(saved.data):!found,
    'Document changed during verification','conflict')
  if(script)await ctx.documents.refreshSynced(actual)
  else {
    await ctx.lists.loadWatchlists()
    if(saved)ctx.lists.restoreSelection(id)
  }
  return found ? {...view(found),verified:true} : {id,deleted:true,verified:true}
}
