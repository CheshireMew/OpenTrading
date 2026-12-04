import {__opentradingParsePine} from 'pinets'
import {lowerPineVaripFields} from './pineVaripCompat.mjs'
import {maskPineCode,stripPineImports,pineNativeNamespaces as nativeNamespaces} from './pineLibrarySyntax.mjs'

const copy=value=>structuredClone(value)
const identifier=name=>({type:'Identifier',name})
const paramId=param=>param.type==='AssignmentPattern'?param.left:param
const calleeName=node=>node?.type==='Identifier'?node.name:node?.type==='MemberExpression'&&!node.computed?calleeName(node.object)+'.'+node.property.name:''
const declaredNames=node=>node?.type==='Identifier'?[node.name]:node?.type==='ArrayPattern'?node.elements.flatMap(declaredNames):[]

function parseLibrary(library){
  const stripped=stripPineImports(library.compileSource??library.source),code=maskPineCode(stripped.source),exports=new Set()
  let source=stripped.source
  for(const match of [...code.matchAll(/^export\s+(?:(type|enum|method)\s+)?([^\n]*)/gm)].reverse()){
    const remainder=match[2],name=match[1]?remainder.match(/^([A-Za-z_]\w*)/)?.[1]:remainder.match(/^([A-Za-z_]\w*)\s*\(/)?.[1]??remainder.match(/^const\s+(?:int|float|bool|string|color)\s+([A-Za-z_]\w*)\s*=/)?.[1]
    if(!name)throw Object.assign(new Error(`Pine 库 ${library.id} 的 export 声明无效`),{line:code.slice(0,match.index).split('\n').length,column:1,library:library.id})
    exports.add(name);source=source.slice(0,match.index)+source.slice(match.index+6).replace(/^[ \t]+/,'')
  }
  const lowered=lowerPineVaripFields(source),parsed=__opentradingParsePine(lowered.source)
  if(!parsed.success)throw Object.assign(new Error(`Pine 库 ${library.id}：${parsed.error}`),{library:library.id})
  const declaration=parsed.ast.body.find(node=>node.type==='ExpressionStatement'&&calleeName(node.expression?.callee)==='library')
  const args=declaration?.expression.arguments??[],title=args.find(arg=>arg.type==='Literal'&&typeof arg.value==='string')?.value??args.find(arg=>arg.type==='AssignmentExpression'&&arg.left?.name==='title')?.right?.value
  if(title!==library.id.split('/')[1])throw new Error(`Pine 库 ${library.id} 的 library() 名称必须为 ${library.id.split('/')[1]}`)
  if(!exports.size)throw new Error(`Pine 库 ${library.id} 没有 export 声明`)
  return {ast:parsed.ast,exports,fields:lowered.fields}
}

function entries(ast){
  return ast.body.flatMap(node=>node.type==='VariableDeclaration'?node.declarations.map(declaration=>({node:{...node,declarations:[declaration]},names:declaredNames(declaration.id)})):
    node.type==='FunctionDeclaration'?[{node,names:[node.id.name]}]:node.type==='TypeDefinition'?[{node,names:[node.name]}]:[])
}
function typeKind(node){
  if(node.type==='FunctionDeclaration')return 'function'
  if(node.type==='TypeDefinition')return 'type'
  return node.kind==='const'&&node.declarations[0]?.init?.type==='ObjectExpression'?'enum':'variable'
}
const stripQualifier=type=>String(type??'').replace(/\b(?:const|input|simple|series)\s+/g,'').trim()

export function compileLibraryAst(root,graph,rootImports,varipFields){
  const units=new Map(),allNodes=[]
  const identifiers=new Set()
  const collect=node=>{if(!node||typeof node!=='object')return;if(node.type==='Identifier')identifiers.add(node.name);for(const [key,value] of Object.entries(node))if(key!=='args'){if(Array.isArray(value))value.forEach(collect);else if(value&&typeof value==='object')collect(value)}}
  collect(root)
  let prefix='__otlib_'
  while([...identifiers].some(name=>name.startsWith(prefix)))prefix='_'+prefix
  for(const [index,library] of graph.entries()){
    const parsed=parseLibrary(library),members=entries(parsed.ast),bindings=new Map()
    for(const entry of members)for(const name of entry.names)bindings.set(name,{name:prefix+index+'_'+name,kind:typeKind(entry.node),nodes:[]})
    for(const entry of members)for(const name of entry.names)bindings.get(name).nodes.push(entry.node)
    for(const name of parsed.exports)if(!bindings.has(name))throw new Error(`Pine 库 ${library.id} 没有声明导出成员 ${name}`)
    units.set(library.id,{library,...parsed,members,bindings,prefix:prefix+index+'_'})
  }
  const functionBindings=[...units.values()].flatMap(unit=>[...unit.bindings.values()].filter(binding=>binding.kind==='function').map(binding=>({unit,binding})))
  const functionName=(binding,node)=>binding.nodes.length>1?binding.name+'__'+binding.nodes.indexOf(node):binding.name

  function aliases(imports){
    const map=new Map()
    for(const item of imports){if(map.has(item.alias))throw Object.assign(new Error(`重复的 Pine 库别名 ${item.alias}`),{line:item.line,column:1});map.set(item.alias,units.get(item.id))}
    return map
  }
  function exported(unit,name,line){
    if(!unit.exports.has(name))throw Object.assign(new Error(`Pine 库 ${unit.library.id} 没有导出 ${name}`),{line:line??1,column:1})
    return unit.bindings.get(name)
  }

  function transform(node,unit,imports,scope=new Map(),uses=new Set(),line=1){
    if(!node||typeof node!=='object')return node
    line=node._line??line
    const bindings=unit?.bindings??new Map()
    const typeRef=value=>String(value??'').replace(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?/g,name=>{
      const [alias,member]=name.split('.')
      if(member&&imports.has(alias)){const binding=exported(imports.get(alias),member,line);uses.add(binding.name);return binding.name}
      const binding=bindings.get(name)
      if(binding&&['type','enum'].includes(binding.kind)){uses.add(binding.name);return binding.name}
      return name
    })
    function inferred(value){
      if(!value)return ''
      if(value.type==='Literal')return typeof value.value==='number'?String(value.raw??value.value).match(/[.eE]/)?'float':'int':typeof value.value==='boolean'?'bool':typeof value.value==='string'?'string':''
      if(value.type==='Identifier')return stripQualifier(scope.get(value.name)??bindings.get(value.name)?.nodes[0]?.declarations?.[0]?.id?.varType??(['open','high','low','close','hl2','hlc3','ohlc4','volume'].includes(value.name)?'float':''))
      if(value.type==='CallExpression'){
        if(value.callee.type==='MemberExpression'&&value.callee.property.name==='new')return typeRef(calleeName(value.callee.object))
        const name=calleeName(value.callee),found=functionBindings.find(({binding})=>binding.name===name||binding.nodes.some(node=>functionName(binding,node)===name)),own=bindings.get(name)??found?.binding
        const fn=own?.nodes.find(n=>n.type==='FunctionDeclaration'),owner=found?.unit??unit
        if(fn){
          const explicit=fn.returnType??fn.id.returnType;if(explicit)return qualifyType(owner,explicit)
          const last=fn.body.body.at(-1)?.argument
          if(last?.type==='Identifier'){const param=fn.params.map(paramId).find(param=>param.name===last.name);if(param)return qualifyType(owner,param.varType)}
          if(last?.type==='CallExpression'&&last.callee.type==='MemberExpression'&&last.callee.property.name==='new')return qualifyType(owner,calleeName(last.callee.object))
          if(last&&last!==value)return inferred(last)
        }
      }
      if(value.type==='BinaryExpression')return ['<','>','<=','>=','==','!=','and','or'].includes(value.operator)?'bool':inferred(value.left)==='float'||inferred(value.right)==='float'?'float':inferred(value.left)
      return ''
    }
    const qualifyType=(owner,type)=>stripQualifier(String(type??'').replace(/[A-Za-z_]\w*/g,name=>['type','enum'].includes(owner.bindings.get(name)?.kind)?owner.bindings.get(name).name:name))
    function selectOverload(owner,binding,args){
      if(binding.nodes.length===1)return binding.name
      const candidates=[]
      for(const fn of binding.nodes){
        const values=Array(fn.params.length),paramNames=fn.params.map(param=>paramId(param).name)
        let positional=0,valid=true,score=0
        for(const argument of args){
          const named=argument.type==='AssignmentExpression'&&argument.operator==='=',at=named?paramNames.indexOf(argument.left.name):positional++
          if(at<0||at>=values.length||values[at]){valid=false;break}
          values[at]=named?argument.right:argument
        }
        for(let at=0;at<fn.params.length&&valid;at++){
          if(!values[at]){if(fn.params[at].type!=='AssignmentPattern')valid=false;continue}
          const expected=qualifyType(owner,paramId(fn.params[at]).varType),actual=inferred(values[at])
          if(actual===expected)score+=4
          else if(actual==='int'&&expected==='float')score+=2
          else if(actual&&expected)valid=false
        }
        if(valid)candidates.push({fn,score})
      }
      candidates.sort((a,b)=>b.score-a.score)
      if(!candidates.length||candidates[1]?.score===candidates[0].score)throw Object.assign(new Error(`Pine 库 ${owner.library.id} 的重载调用无法确定，请提供明确的参数类型`),{line,column:1})
      return functionName(binding,candidates[0].fn)
    }
    const visit=(value,nextScope=scope)=>transform(value,unit,imports,nextScope,uses,line)
    if(node.type==='Program'||node.type==='BlockStatement'){
      const local=node.type==='Program'?scope:new Map(scope)
      node.body=node.body.map(statement=>visit(statement,local));return node
    }
    if(node.type==='FunctionDeclaration'){
      const local=new Map(scope)
      for(const param of node.params){const id=paramId(param);if(id.varType)id.varType=typeRef(id.varType);local.set(id.name,id.varType??'')}
      node.params=node.params.map(param=>param.type==='AssignmentPattern'?{...param,right:visit(param.right,local)}:param)
      node.body=visit(node.body,local)
      if(node.returnType)node.returnType=typeRef(node.returnType)
      if(node.id.returnType)node.id.returnType=typeRef(node.id.returnType)
      if(bindings.has(node.id.name)){const binding=bindings.get(node.id.name);node.id.name=node.__otlibFunctionName??binding.name;uses.add(binding.name);delete node.__otlibFunctionName}
      return node
    }
    if(node.type==='VariableDeclaration'){
      for(const declaration of node.declarations){
        declaration.init=visit(declaration.init)
        const ids=declaration.id.type==='ArrayPattern'?declaration.id.elements:[declaration.id]
        for(const id of ids){
          if(id.varType)id.varType=typeRef(id.varType)
          const type=id.varType??inferred(declaration.init)
          // Top-level declarations are renamed before traversal; local names
          // stay local, including a parameter/variable shadowing a module name.
          scope.set(id.name,type)
        }
        if(declaration.varType)declaration.varType=typeRef(declaration.varType)
      }
      return node
    }
    if(node.type==='TypeDefinition'){
      const original=node.name;node.name=bindings.get(original)?.name??original
      for(const field of node.fields){field.type=typeRef(field.type);field.defaultValue=visit(field.defaultValue)}
      if(unit?.fields.has(original))varipFields.set(node.name,unit.fields.get(original))
      return node
    }
    if(node.type==='ForStatement'){
      const local=new Map(scope);node.init=visit(node.init,local);node.test=visit(node.test,local);node.update=visit(node.update,local);node.body=visit(node.body,local);return node
    }
    if(node.type==='MemberExpression'&&!node.computed&&node.object?.type==='Identifier'&&imports.has(node.object.name)&&!scope.has(node.object.name)){
      if(nativeNamespaces.has(node.object.name)&&!imports.get(node.object.name).exports.has(node.property.name))return node
      const binding=exported(imports.get(node.object.name),node.property.name,line);uses.add(binding.name);return identifier(binding.name)
    }
    if(node.type==='CallExpression'){
      if(node.callee.type==='MemberExpression'&&!node.callee.computed&&!imports.has(node.callee.object?.name)){
        const receiverType=inferred(node.callee.object),methodName=node.callee.property.name
        const allowed=unit?[unit]:[...new Set(imports.values())]
        const candidates=allowed.flatMap(owner=>[...owner.bindings.entries()].filter(([name,binding])=>name===methodName&&(unit||owner.exports.has(name))&&binding.nodes.some(fn=>fn.id?.isMethod&&qualifyType(owner,paramId(fn.params[0])?.varType)===receiverType)).map(([,binding])=>({owner,binding})))
        if(candidates.length>1)throw Object.assign(new Error(`Pine 方法 ${methodName} 有多个匹配的库，请使用库别名调用`),{line,column:1})
        if(candidates.length===1){const {binding}=candidates[0];node.arguments=[node.callee.object,...node.arguments];node.callee=identifier(binding.name);uses.add(binding.name)}
      }
      node.callee=visit(node.callee);node.arguments=node.arguments.map(argument=>argument.type==='AssignmentExpression'&&argument.operator==='='?{...argument,right:visit(argument.right)}:visit(argument));node.args=node.arguments
      if(node.callee.type==='Identifier'){
        const match=functionBindings.find(({binding})=>binding.name===node.callee.name)
        if(match)node.callee.name=selectOverload(match.unit,match.binding,node.arguments)
      }
      return node
    }
    if(node.type==='MemberExpression'){
      if(!(node.object.type==='Identifier'&&nativeNamespaces.has(node.object.name)))node.object=visit(node.object)
      if(node.computed)node.property=visit(node.property)
      return node
    }
    if(node.type==='Identifier'){
      if(!scope.has(node.name)&&bindings.has(node.name)){const binding=bindings.get(node.name);uses.add(binding.name);node.name=binding.name}
      return node
    }
    if(node.type==='Property'){node.value=visit(node.value);if(node.computed)node.key=visit(node.key);return node}
    if(node.varType)node.varType=typeRef(node.varType)
    for(const [key,value] of Object.entries(node)){
      if(['type','_line','raw','varType','args','id'].includes(key))continue
      if(Array.isArray(value))node[key]=value.map(item=>item&&typeof item==='object'?visit(item):item)
      else if(value&&typeof value==='object'&&value.type)node[key]=visit(value)
    }
    return node
  }

  for(const unit of units.values()){
    const imports=aliases(unit.library.imports),records=[]
    for(const entry of unit.members){
      const original=copy(entry.node)
      if(original.type==='FunctionDeclaration')original.__otlibFunctionName=functionName(unit.bindings.get(entry.names[0]),entry.node)
      // Rename only the outer variable binding, not a local with the same name.
      if(original.type==='VariableDeclaration')for(const declaration of original.declarations){
        const ids=declaration.id.type==='ArrayPattern'?declaration.id.elements:[declaration.id]
        for(const id of ids)id.name=unit.bindings.get(id.name).name
      }
      const uses=new Set(),rewritten=transform(original,unit,imports,new Map(),uses)
      records.push({...entry,node:rewritten,uses})
    }
    const required=new Set([...unit.exports].map(name=>unit.bindings.get(name).name)),selected=new Set()
    let changed=true
    while(changed){changed=false;for(const record of records)if(record.names.some(name=>required.has(unit.bindings.get(name).name))&&!selected.has(record)){
      selected.add(record);for(const name of record.uses)required.add(name);changed=true
    }}
    for(const record of records.filter(record=>selected.has(record))){
      const node=record.node
      const check=value=>{
        if(!value||typeof value!=='object')return
        if(value.type==='CallExpression'&&calleeName(value.callee).startsWith('input.'))throw new Error(`Pine 库 ${unit.library.id} 的导出代码不能依赖 input`)
        for(const [key,child] of Object.entries(value))if(key!=='args'){if(Array.isArray(child))child.forEach(check);else if(child&&typeof child==='object')check(child)}
      }
      check(node)
      if(node.type==='VariableDeclaration')for(const declaration of node.declarations){const type=stripQualifier(declaration.id.varType);if(/array|matrix|map/.test(type)||[...unit.bindings.values()].some(b=>b.kind==='type'&&b.name===type))throw new Error(`Pine 库 ${unit.library.id} 的导出代码不能依赖全局对象`)}
      if(node.type==='VariableDeclaration'){
        const forbidden=new Set('open high low close volume hl2 hlc3 ohlc4 hlcc4 time time_close timenow bar_index last_bar_index'.split(' '))
        const constant=value=>{
          if(!value||typeof value!=='object')return
          if(value.type==='Property'){constant(value.value);return}
          if(value.type==='MemberExpression'){constant(value.object);if(value.computed)constant(value.property);return}
          if(value.type==='Identifier'&&forbidden.has(value.name)||value.type==='CallExpression'&&!/^(?:math|str|color)\./.test(calleeName(value.callee)))throw new Error(`Pine 库 ${unit.library.id} 的导出代码只能依赖全局常量`)
          for(const [key,child] of Object.entries(value))if(key!=='args'){if(Array.isArray(child))child.forEach(constant);else if(child&&typeof child==='object')constant(child)}
        }
        for(const declaration of node.declarations)constant(declaration.init)
      }
      if(node.type==='FunctionDeclaration'&&node.id.isMethod){
        node.id.isMethod=false
      }
      allNodes.push(node)
    }
  }
  const rootScope=new Map(entries(root).flatMap(entry=>entry.names.map(name=>[name,''])))
  const transformed=transform(root,null,aliases(rootImports),rootScope)
  return {...transformed,body:[...allNodes,...transformed.body]}
}
