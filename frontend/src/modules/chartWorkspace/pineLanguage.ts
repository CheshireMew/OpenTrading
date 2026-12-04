import catalog from './pineEditorCatalog.json'
import {maskPineCode,pineImports,pineLibraryExports} from './pineLibrarySyntax.mjs'

export type PineParameter={name:string;type?:string;optional?:boolean;rest?:boolean}
export type PineCompletion={name:string;kind:string;parameters?:PineParameter[];overloads?:PineParameter[][];line?:number;column?:number;library?:string}
export type PineDiagnostic={message:string;name:string;code:'unknownPineFunction'|'unknownPineLibraryMember';line:number;column:number;length:number}
export const pineBuiltins=catalog.entries as PineCompletion[]
const byName=new Map(pineBuiltins.map(entry=>[entry.name,entry]))
const roots=new Set(pineBuiltins.map(entry=>entry.name.split('.')[0]))
export const pineKeywords='if else for while switch var varip const simple series type method export import as and or not break continue true false int float bool string color footprint volume_row'.split(' ')
const location=(source:string,offset:number)=>({line:source.slice(0,offset).split('\n').length,column:offset-source.lastIndexOf('\n',offset-1)})
function editorCode(source:string){
  const output=source.split('');let quote='',comment=false
  for(let i=0;i<source.length;i++){
    const char=source[i]!
    if(comment){if(char==='\n')comment=false;else output[i]=' ';continue}
    if(quote){if(char!=='\n'&&char!=='\r')output[i]=' ';if(char==='\\'){i++;if(i<source.length&&source[i]!=='\n')output[i]=' '}else if(char===quote)quote='';continue}
    if(char==='"'||char==="'"){quote=char;output[i]=' '}
    else if(char==='/'&&source[i+1]==='/'){comment=true;output[i]=' ';output[++i]=' '}
  }
  return output.join('')
}

export function pineDefinitions(source:string):PineCompletion[]{
  const code=maskPineCode(source),entries:PineCompletion[]=[]
  const add=(name:string,kind:string,start:number,parameters?:PineParameter[])=>entries.push({name,kind,...location(source,start),parameters})
  for(const match of code.matchAll(/^[ \t]*(?:export\s+)?(?:method\s+)?([A-Za-z_]\w*)\s*\(([^)]*)\)\s*=>/gm)){
    const name=match[1]!,start=match.index!+match[0].indexOf(name)
    const parameters=match[2]!.split(',').map(text=>text.trim()).filter(Boolean).map(text=>{
      const [declaration]=text.split('='),words=declaration!.trim().split(/\s+/)
      return {name:words[words.length-1]!,type:words.length>1?words.slice(0,-1).join(' '):'series',optional:text.includes('=')}
    })
    add(name,'function',start,parameters)
  }
  for(const match of code.matchAll(/^[ \t]*(?:(?:var|varip|const|simple|series)\s+)*(?:(?:[A-Za-z_]\w*(?:<[^>\n]+>)?)\s+)?([A-Za-z_]\w*)\s*=(?!=|>)/gm))add(match[1]!,'value',match.index!+match[0].slice(0,match[0].indexOf('=')).lastIndexOf(match[1]!))
  for(const match of code.matchAll(/^[ \t]*\[([^\]\n]+)\]\s*=/gm))for(const item of match[1]!.matchAll(/[A-Za-z_]\w*/g))add(item[0],'value',match.index!+match[0].indexOf('[')+1+item.index!)
  for(const match of code.matchAll(/^[ \t]*(?:export\s+)?(?:type|enum)\s+([A-Za-z_]\w*)/gm))add(match[1]!,'type',match.index!+match[0].lastIndexOf(match[1]!))
  return entries
}

export function pineSourceCatalog(source:string,libraries:Record<string,string>={}):PineCompletion[]{
  const entries=[...pineBuiltins,...pineDefinitions(source)]
  try{for(const imported of pineImports(source)){
    entries.push({name:imported.alias,kind:'namespace',line:imported.line,column:1,library:imported.id})
    const library=libraries[imported.id]
    if(library){const exports=pineLibraryExports(library);for(const entry of pineDefinitions(library))if(exports.has(entry.name))entries.push({...entry,name:imported.alias+'.'+entry.name,library:imported.id})}
  }}catch{ /* An unfinished import is diagnosed by the parser after typing. */ }
  return entries
}

export function pineWord(source:string,offset:number){
  const code=editorCode(source),left=code.slice(0,offset).match(/[A-Za-z_][\w.]*$/)?.[0]??'',right=code.slice(offset).match(/^[\w.]*/)?.[0]??''
  return {text:left+right,start:offset-left.length,end:offset+right.length}
}

export function pineCall(source:string,offset:number){
  const code=editorCode(source.slice(0,offset)),stack:{kind:string;name?:string;parameter:number;start:number;names:string[]}[]=[]
  for(let i=0;i<code.length;i++){
    const char=code[i]!
    if('([{'.includes(char))stack.push({kind:char,name:char==='('?code.slice(0,i).match(/([A-Za-z_][\w.]*)\s*(?:<[^<>]*>)?\s*$/)?.[1]:undefined,parameter:0,start:i+1,names:[]})
    else if(')]}'.includes(char))stack.pop()
    else if(char===','&&stack[stack.length-1]?.kind==='('){const frame=stack[stack.length-1]!,name=code.slice(frame.start,i).match(/^\s*([A-Za-z_]\w*)\s*=(?!=|>)/)?.[1];if(name)frame.names.push(name);frame.parameter++;frame.start=i+1}
  }
  const call=[...stack].reverse().find(frame=>frame.name)
  if(!call)return undefined
  const named=code.slice(call.start).match(/^\s*([A-Za-z_]\w*)\s*=(?!=|>)/)?.[1]
  return {...call,name:call.name!,named,names:[...call.names,...named?[named]:[]]}
}

export function pineCompletions(source:string,offset:number,libraries:Record<string,string>={}):PineCompletion[]{
  const code=editorCode(source),prefix=code.slice(0,offset).match(/[A-Za-z_][\w.]*$/)?.[0]??''
  if(!prefix&&source[offset-1]?.trim()&&!code[offset-1]?.trim())return []
  const parent=prefix.includes('.')?prefix.slice(0,prefix.lastIndexOf('.')+1):''
  const entries=pineSourceCatalog(source,libraries)
  const call=pineCall(source,offset),active=call?entries.find(entry=>entry.name===call.name):undefined
  const parameters=active?pineSignatures(active).flat().filter(parameter=>!parameter.rest&&parameter.name.startsWith(prefix)).map(parameter=>({name:parameter.name+' = ',kind:'parameter'})):[]
  const selected=entries.filter(entry=>entry.name.startsWith(prefix)&&entry.name.startsWith(parent)&&!entry.name.slice(parent.length).includes('.'))
  const seen=new Set<string>()
  return [...(parent?[]:parameters),...selected,...(parent?[]:pineKeywords.filter(word=>word.startsWith(prefix)).map(name=>({name,kind:'keyword'})))].filter(entry=>{if(seen.has(entry.name))return false;seen.add(entry.name);return true})
}

export function pineDiagnostics(source:string,libraries:Record<string,string>={}):PineDiagnostic[]{
  const code=maskPineCode(source),entries=pineSourceCatalog(source,libraries),known=new Set(entries.map(entry=>entry.name)),local=new Set(pineDefinitions(source).map(entry=>entry.name)),aliases=new Set(entries.filter(entry=>entry.library&&!entry.name.includes('.')).map(entry=>entry.name)),messages:PineDiagnostic[]=[]
  for(const match of code.matchAll(/\b([A-Za-z_][\w.]*)\s*(?:<[^<>\n]*>)?\s*\(/g)){
    const name=match[1]!,root=name.split('.')[0]!
    if(known.has(name)||pineKeywords.includes(name)||['library','na','max_bars_back'].includes(name))continue
    if(name.includes('.')&&!aliases.has(root)&&(!roots.has(root)||local.has(root)))continue
    // UDT method receivers and local function arguments are resolved at run time.
    if(!name.includes('.')&&new RegExp(`\\b${name}\\s*(?:,|\\))`).test(code.slice(0,match.index)))continue
    const at=location(source,match.index!)
    messages.push({...at,name,code:aliases.has(root)?'unknownPineLibraryMember':'unknownPineFunction',length:name.length,message:aliases.has(root)?`未找到库成员 ${name}`:`当前引擎没有函数 ${name}`})
  }
  return messages
}

export function pineSignatures(entry:PineCompletion){return entry.overloads??[entry.parameters??[]]}
export function pineActiveSignature(entry:PineCompletion,call:{parameter:number;named?:string;names?:string[]}){
  const signatures=pineSignatures(entry),names=call.names??(call.named?[call.named]:[])
  const index=signatures.findIndex(fields=>(fields.length>call.parameter||fields[fields.length-1]?.rest)&&names.every(name=>fields.some(field=>field.name===name)))
  return index<0?signatures.length-1:index
}
export function pineSignature(entry:PineCompletion,parameters=entry.parameters??[]){return entry.name+'('+parameters.map(p=>(p.rest?'…':'')+p.name+(p.optional?'?':'')+(p.type?': '+p.type:'')).join(', ')+')'}
export function pineBuiltin(name:string){return byName.get(name)}
