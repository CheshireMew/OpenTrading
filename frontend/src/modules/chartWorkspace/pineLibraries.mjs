import { zigLibV1 } from './pineLibraries/ziglibV1.mjs'
import {compileLibraryAst} from './pineLibraryAst.mjs'
import {libraryIdPattern,maskPineCode,stripPineImports} from './pineLibrarySyntax.mjs'

export const pineLibraries = Object.freeze([zigLibV1])
let configured={}
const hook=Symbol.for('opentrading.pine.astLinker')
export function setPineLibrarySources(value={}){
  if(Object.keys(value).length>64)throw new Error('一次运行最多使用 64 个 Pine 库版本')
  let bytes=0
  for(const [id,source] of Object.entries(value)){
    if(!libraryIdPattern.test(id)||typeof source!=='string'||!source.trim())throw new Error(`Pine 库源码或标识无效：${id}`)
    bytes+=source.length
  }
  if(bytes>8*1024*1024)throw new Error('Pine 库源码合计超过 8 MB')
  configured={...value}
}
export function withPineLibraryScope(linked,read){
  if(!linked?.imports.length)return read()
  const previous=globalThis[hook]
  globalThis[hook]=ast=>{linked.varipFields.clear();return compileLibraryAst(ast,linked.graph,linked.rootImports,linked.varipFields)}
  try{return read()}finally{if(previous===undefined)delete globalThis[hook];else globalThis[hook]=previous}
}

function exportedFunction(library) {
  const original = library.source.slice(library.source.indexOf('export zigzag'), library.source.indexOf('\n[direction, z1, z2] = request.security')).trim()
  // PineTS 0.9.34 does not lower a history reference on an inline expression,
  // and highestbars/lowestbars require their implicit high/low source explicitly.
  // Name those same series before applying [1]; retain the original formulas.
  return original.replace(
    '    hr = ta.barssince(not (_high[-ta.highestbars(depth)] - _high > deviation*syminfo.mintick)[1])\n    lr = ta.barssince(not (_low - _low[-ta.lowestbars(depth)] > deviation*syminfo.mintick)[1])',
    '    highOffset = -ta.highestbars(high, depth)\n    lowOffset = -ta.lowestbars(low, depth)\n    highDeviation = _high[highOffset] - _high > deviation*syminfo.mintick\n    lowDeviation = _low - _low[lowOffset] > deviation*syminfo.mintick\n    hr = ta.barssince(not highDeviation[1])\n    lr = ta.barssince(not lowDeviation[1])')
}

// Source documents keep their original imports. Only the compiler's AST is
// linked; versions and complete source texts are preserved in each run.
export function linkPineLibraries(source,code=maskPineCode(source),provided=configured){
  if(!/\bimport\b/.test(code))return {source,lineMap:[],imports:[],snapshot:{},varipFields:new Map()}
  const stripped=stripPineImports(source),graph=[],seen=new Set(),stack=[]
  const visit=record=>{
    if(stack.includes(record.id))throw Object.assign(new Error('Pine 库循环依赖：'+[...stack,record.id].join(' → ')),{line:record.line,column:1})
    if(seen.has(record.id))return
    const builtin=pineLibraries.find(item=>item.id===record.id)
    const text=provided[record.id]??builtin?.source
    if(!text)throw Object.assign(new Error(`尚未接入 Pine 库 ${record.id}，请提供该版本的完整源码`),{line:record.line,column:1})
    if(seen.size+stack.length>=64)throw new Error('一次运行最多使用 64 个 Pine 库版本')
    const isBuiltin=builtin&&text.replace(/\r\n/g,'\n')===builtin.source.replace(/\r\n/g,'\n')
    const compileSource=isBuiltin?'//@version=5\nlibrary("ZigLib")\n'+exportedFunction(builtin):text
    const imports=stripPineImports(compileSource).imports
    stack.push(record.id);for(const item of imports)visit(item);stack.pop()
    seen.add(record.id);graph.push({id:record.id,source:text,compileSource,imports})
  }
  for(const record of stripped.imports)visit(record)
  return {source:stripped.source,lineMap:source.split('\n').map((_,index)=>index+1),imports:stripped.imports.map(item=>item.alias),rootImports:stripped.imports,graph,
    snapshot:Object.fromEntries(graph.map(library=>[library.id,library.source])),varipFields:new Map()}
}
