import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import {pineBuiltins,pineCall,pineCompletions,pineDefinitions,pineSignature,pineSignatures,pineActiveSignature,pineSourceCatalog,pineWord,type PineCompletion} from './pineLanguage'

const libraries=new WeakMap<Monaco.editor.ITextModel,()=>Record<string,string>>()
let installed=false
export function bindPineLanguage(model:Monaco.editor.ITextModel,readLibraries:()=>Record<string,string>){libraries.set(model,readLibraries);return()=>libraries.delete(model)}
const catalog=(model:Monaco.editor.ITextModel)=>pineSourceCatalog(model.getValue(),libraries.get(model)?.()??{})

export function installPineLanguageServices(monaco:typeof Monaco){
  if(installed)return
  installed=true
  const kind=(entry:PineCompletion)=>entry.kind==='function'?monaco.languages.CompletionItemKind.Function:entry.kind==='namespace'?monaco.languages.CompletionItemKind.Module:entry.kind==='type'?monaco.languages.CompletionItemKind.Class:entry.kind==='keyword'?monaco.languages.CompletionItemKind.Keyword:entry.kind==='parameter'?monaco.languages.CompletionItemKind.Property:monaco.languages.CompletionItemKind.Variable
  monaco.languages.registerCompletionItemProvider('pine',{
    triggerCharacters:['.'],
    provideCompletionItems(model,position){
      const source=model.getValue(),offset=model.getOffsetAt(position),word=model.getWordUntilPosition(position)
      const prefix=source.slice(0,offset).match(/[A-Za-z_][\w.]*$/)?.[0]??'',parent=prefix.includes('.')?prefix.slice(0,prefix.lastIndexOf('.')+1):''
      const range=new monaco.Range(position.lineNumber,word.startColumn,position.lineNumber,word.endColumn)
      const suggestions=pineCompletions(source,offset,libraries.get(model)?.()??{}).map(entry=>{
        const name=entry.name.slice(parent.length),call=entry.kind==='function'&&source[offset]!=='('
        const required=entry.parameters?.filter(p=>!p.optional&&!p.rest)??[]
        const args=required.map((p,i)=>'${'+(i+1)+':'+p.name+'}').join(', ')
        return {label:name,kind:kind(entry),range,insertText:call?name+'('+args+'$0)':name,insertTextRules:call?monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet:undefined,
          detail:entry.kind==='function'?pineSignature(entry):entry.library??'PineTS 0.9.34',sortText:entry.kind==='parameter'?'0'+name:entry.line?'1'+name:'2'+name}
      })
      return {suggestions}
    },
  })
  monaco.languages.registerSignatureHelpProvider('pine',{
    signatureHelpTriggerCharacters:['(',',','='],signatureHelpRetriggerCharacters:[')'],
    provideSignatureHelp(model,position){
      const call=pineCall(model.getValue(),model.getOffsetAt(position)),entry=call?catalog(model).find(entry=>entry.name===call.name):undefined
      if(!call||!entry?.parameters?.length)return null
      const forms=pineSignatures(entry),activeSignature=pineActiveSignature(entry,call),fields=forms[activeSignature]!
      const signatures=forms.map(fields=>{
        let cursor=entry.name.length+1
        const parameters:Monaco.languages.ParameterInformation[]=fields.map(p=>{const text=(p.rest?'…':'')+p.name+(p.optional?'?':'')+(p.type?': '+p.type:''),label:[number,number]=[cursor,cursor+text.length];cursor+=text.length+2;return {label}})
        return {label:pineSignature(entry,fields),parameters,documentation:entry.library??'PineTS 0.9.34'}
      })
      const named=call.named?fields.findIndex(parameter=>parameter.name===call.named):-1
      return {value:{signatures,activeSignature,activeParameter:Math.min(Math.max(0,named>=0?named:call.parameter),fields.length-1)},dispose(){}}
    },
  })
  monaco.languages.registerHoverProvider('pine',{
    provideHover(model,position){
      const source=model.getValue(),word=pineWord(source,model.getOffsetAt(position)),entry=catalog(model).find(entry=>entry.name===word.text)
      if(!entry)return null
      const start=model.getPositionAt(word.start),end=model.getPositionAt(word.end)
      return {range:new monaco.Range(start.lineNumber,start.column,end.lineNumber,end.column),contents:[{value:'```pine\n'+(entry.kind==='function'?pineSignatures(entry).map(fields=>pineSignature(entry,fields)).join('\n'):entry.name)+'\n```'},{value:entry.library??(pineBuiltins.some(item=>item===entry)?'PineTS 0.9.34':'')}]}
    },
  })
  monaco.languages.registerDefinitionProvider('pine',{
    provideDefinition(model,position){
      const word=pineWord(model.getValue(),model.getOffsetAt(position)),entry=pineDefinitions(model.getValue()).find(entry=>entry.name===word.text)
      return entry?.line&&entry.column?{uri:model.uri,range:new monaco.Range(entry.line,entry.column,entry.line,entry.column+entry.name.length)}:null
    },
  })
  monaco.languages.registerDocumentSymbolProvider('pine',{
    provideDocumentSymbols(model){return pineDefinitions(model.getValue()).map(entry=>({name:entry.name,detail:entry.kind==='function'?pineSignature(entry):entry.kind,
      kind:entry.kind==='function'?monaco.languages.SymbolKind.Function:entry.kind==='type'?monaco.languages.SymbolKind.Class:monaco.languages.SymbolKind.Variable,tags:[],
      range:new monaco.Range(entry.line!,entry.column!,entry.line!,model.getLineMaxColumn(entry.line!)),selectionRange:new monaco.Range(entry.line!,entry.column!,entry.line!,entry.column!+entry.name.length)}))},
  })
}
