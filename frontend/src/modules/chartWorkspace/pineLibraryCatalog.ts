import type {WorkspaceDocument} from './generatedContracts'
import {linkPineLibraries} from './pineLibraries.mjs'

export type PineLibrarySources=Record<string,string>
const bundles=new Map<string,{source:string;libraries:PineLibrarySources}>()
export function pineLibraryCatalog(documents:WorkspaceDocument[]):PineLibrarySources{
  const result:PineLibrarySources={}
  for(const document of documents){
    const id=document.data.library_id
    if(typeof id!=='string')continue
    const source=String(document.data.source??'')
    if(result[id]!==undefined&&result[id]!==source)throw new Error(`Pine 库 ${id} 有多份不同源码，请为修改后的库使用新版本号`)
    result[id]=source
  }
  return result
}
export function capturePineLibraries(source:string,available:PineLibrarySources):PineLibrarySources{
  return linkPineLibraries(source,undefined,available).snapshot
}
export function rememberPineLibraries(id:string,source:string,libraries:PineLibrarySources){
  bundles.set(id,{source,libraries:{...libraries}})
  while(bundles.size>256)bundles.delete(bundles.keys().next().value!)
}
export function rememberedPineLibraries(id:string,source:string){
  const value=bundles.get(id)
  return value?.source===source?{...value.libraries}:undefined
}
