// Track the compiler's scoped identifiers, including separate function call
// contexts. Mutable Pine objects keep their identity when rollback restores data.
export function pineVaripKeys(generated){
  return [...new Set([...generated.matchAll(/["']__opentradingVarip:[^"']+["'];\s*\$[\w$]*\.get\(\$[\w$]*\.var\.([\w$]+),\s*0\);/g)].map(match=>match[1]))]
}
export const pineHolders=context=>[context,...(context.lctx?.values?.()??[])]
const fieldModes=new WeakMap()
export function lowerPineVaripFields(source){
  let type,indent=0
  const fields=new Map()
  const lines=source.split('\n').map(line=>{
    const declaration=/^(\s*)type\s+([A-Za-z_]\w*)\s*(?:\/\/.*)?$/.exec(line)
    if(declaration){type=declaration[2];indent=declaration[1].length;return line}
    if(type&&line.trim()&&!/^\s*\/\//.test(line)&&(line.match(/^\s*/)[0].length<=indent))type=undefined
    const field=type&&/^(\s*)varip\s+(?:[\w.]+(?:<[^>]+>)?\s+)?([A-Za-z_]\w*)\s*(?:=|$)/.exec(line)
    if(field){const names=fields.get(type)??[];names.push(field[2]);fields.set(type,names);return line.replace(/\bvarip\s+/,'')}
    return line
  })
  return {source:lines.join('\n'),fields}
}
export function bindPineVaripFields(context,fields,generated){
  for(const [name,names] of fields){
    const matches=[...generated.matchAll(new RegExp('\\.(?:var|let|const)\\.(\\w+_'+name+')\\b','g'))]
    for(const key of new Set(matches.map(match=>match[1])))for(const holder of pineHolders(context))
      for(const kind of ['var','let','const']){
        const definition=holder[kind]?.[key]?.data?.at(-1)
        if(definition?._definitionKeys)fieldModes.set(definition,new Set(names))
      }
  }
}
const udtFields=value=>value?._definition&&value?._udt?Object.keys(value._definition):undefined
const point=value=>value&&Object.hasOwn(value,'price')&&Object.hasOwn(value,'time')&&Object.hasOwn(value,'index')
function children(value){
  if(Array.isArray(value))return value
  if(value instanceof Map)return [...value].flat()
  if(Array.isArray(value?.array))return [value.array]
  if(Array.isArray(value?.matrix))return [value.matrix]
  if(value?.map instanceof Map)return [value.map]
  const fields=udtFields(value)
  return fields?fields.map(field=>value[field]):[]
}
function validate(value,seen=new Set()){
  if(value==null||typeof value!=='object'||seen.has(value))return
  seen.add(value)
  if(!Array.isArray(value)&&!(value instanceof Map)&&!Array.isArray(value.array)&&!Array.isArray(value.matrix)&&!(value.map instanceof Map)&&!udtFields(value)&&!point(value))
    throw new Error('varip 仅接受基本值、chart.point、集合及由这些值组成的自定义类型')
  if(value.type&&['line','label','box','table','linefill'].includes(value.type))throw new Error('varip 集合不能保存绘图对象')
  for(const child of children(value))validate(child,seen)
}
export function capturePineObjects(context){
  const seen=new Set(),objects=[]
  const visit=value=>{
    if(value==null||typeof value!=='object'||seen.has(value))return
    seen.add(value)
    if(Array.isArray(value))objects.push({target:value,kind:'array',values:[...value]})
    else if(value instanceof Map)objects.push({target:value,kind:'map',values:[...value]})
    else if(udtFields(value)||point(value)){
      const fields=(udtFields(value)??['time','index','price']).filter(field=>!fieldModes.get(value._udt)?.has(field))
      objects.push({target:value,kind:'fields',values:fields.map(field=>[field,value[field]])})
    }
    for(const child of children(value))visit(child)
  }
  for(const holder of pineHolders(context))for(const kind of ['var','let','const','params'])
    for(const series of Object.values(holder[kind]??{}))if(Array.isArray(series?.data))visit(series.data.at(-1))
  return objects
}
export function retainPineVarip(context,keys){
  const retained=[],exempt=new Set()
  const visit=value=>{
    if(value==null||typeof value!=='object'||exempt.has(value))return
    // A varip UDT reference does not make its ordinary fields varip.
    if(udtFields(value))return
    exempt.add(value);for(const child of children(value))visit(child)
  }
  for(const holder of pineHolders(context))for(const key of keys){
    const series=holder.var?.[key]
    if(!series?.data?.length)continue
    const value=series.data.at(-1);validate(value);visit(value)
    retained.push({holder,key,value})
  }
  const seen=new Set()
  const fields=value=>{
    if(value==null||typeof value!=='object'||seen.has(value))return
    seen.add(value)
    for(const field of fieldModes.get(value._udt)??[]){validate(value[field]);visit(value[field])}
    for(const child of children(value))fields(child)
  }
  for(const holder of pineHolders(context))for(const kind of ['var','let','const','params'])
    for(const series of Object.values(holder[kind]??{}))if(Array.isArray(series?.data))fields(series.data.at(-1))
  return {retained,exempt}
}
export function restorePineObjects(objects,exempt){
  for(const {target,kind,values} of objects??[]){
    if(exempt.has(target))continue
    if(kind==='array'){target.length=0;for(const value of values)target.push(value)}
    else if(kind==='map'){target.clear();for(const [key,value] of values)target.set(key,value)}
    else for(const [field,value] of values)target[field]=value
  }
}
