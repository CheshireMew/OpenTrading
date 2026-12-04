export const libraryIdPattern=/^[A-Za-z0-9_]+\/[A-Za-z_]\w*\/[1-9]\d*$/
export const pineNativeNamespaces=new Set('ta math array matrix map str string color line label box table linefill polyline chart request footprint volume_row strategy input plot plotshape plotchar plotarrow plotbar plotcandle fill bgcolor barcolor hline alert log runtime ticker time timeframe syminfo barstate session format display location size shape xloc yloc position text font currency dayofweek'.split(' '))
export function pineLibraryExports(source){
  return new Set([...maskPineCode(source).matchAll(/^export\s+(?:(?:type|enum|method)\s+([A-Za-z_]\w*)|([A-Za-z_]\w*)\s*\(|const\s+(?:int|float|bool|string|color)\s+([A-Za-z_]\w*)\s*=)/gm)].map(match=>match[1]??match[2]??match[3]))
}
export function maskPineCode(source){
  return source.replace(/\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,value=>value.replace(/[^\n]/g,' '))
}
export function pineImports(source){
  const code=maskPineCode(source),records=[]
  for(const match of code.matchAll(/^([ \t]*)import\b([^\n]*)/gm)){
    const line=code.slice(0,match.index).split('\n').length
    const parts=match[2].trim().match(/^([A-Za-z0-9_]+\/[A-Za-z_]\w*\/[1-9]\d*)(?:\s+as\s+([A-Za-z_]\w*))?$/)
    if(match[1]||!parts)throw Object.assign(new Error('Pine 库导入格式应为 import 作者/库名/版本 [as 别名]'),{line,column:1})
    records.push({id:parts[1],alias:parts[2]??parts[1].split('/')[1],line,start:match.index,end:match.index+match[0].length})
  }
  return records
}
export function stripPineImports(source){
  const imports=pineImports(source)
  for(const {start,end} of imports.toReversed())source=source.slice(0,start)+source.slice(start,end).replace(/[^\r\n]/g,' ')+source.slice(end)
  return {source,imports}
}
export function pineLibraryTitle(source){
  const code=maskPineCode(source),match=/^\s*library\s*\(/m.exec(code)
  if(!match)return undefined
  const rest=source.slice(match.index+match[0].length)
  return rest.match(/^\s*(?:title\s*=\s*)?["']([A-Za-z_]\w*)["']/)?.[1]
}
