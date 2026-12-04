// Identify the request contexts whose footprint values reach a script output.
// The pinned compiler retains unused prefixes when slicing security expressions.
// Those prefixes may execute, but must not consume Pine's one-footprint allowance.
import {pineNativeNamespaces} from './pineLibrarySyntax.mjs'
const name=node=>node?.type==='Identifier'?node.name:node?.type==='MemberExpression'&&!node.computed?name(node.object)+'.'+node.property.name:''
const ids=node=>node?.type==='Identifier'?[node.name]:node?.type==='ArrayPattern'?node.elements.flatMap(ids):[]
const children=node=>Object.entries(node).filter(([key])=>!['args','id','params','property'].includes(key)).flatMap(([,value])=>Array.isArray(value)?value:value&&typeof value==='object'?[value]:[]).filter(value=>value&&typeof value==='object')
const output=value=>/^(plot(?:shape|char|arrow|bar|candle)?|hline|fill|bgcolor|barcolor|alert(?:condition)?|log\.(?:info|warning|error)|runtime\.error|(?:line|label|box|table|polyline|linefill)\.(?:new|set_\w+|cell|delete)|strategy\.(?:entry|order|exit|close|close_all|cancel|cancel_all))$/.test(value)
const literal=value=>({type:'Literal',value,raw:JSON.stringify(value)})
const named=(key,value)=>({type:'Property',key:{type:'Identifier',name:key},value:literal(value),kind:'init',method:false,shorthand:false,computed:false})
function appendValue(node,key,value){const args=[...(node.arguments??node.args??[])];if(args.at(-1)?.type!=='ObjectExpression')args.push({type:'ObjectExpression',properties:[]});args.at(-1).properties.push({...named(key,''),value});node.arguments=args;node.args=args}
const append=(node,key,value)=>appendValue(node,key,literal(value))
const argument=(args,key,index)=>args.at(-1)?.type==='ObjectExpression'?args.at(-1).properties.find(prop=>prop.key.name===key)?.value??(index===args.length-1?undefined:args[index]):args[index]

export function compilePineFootprintAst(root){
  const scopes=new WeakMap(),guards=new WeakMap(),calls=[],callIds=new WeakMap(),footprints=new Map(),requests=new Map(),functionScopes=new WeakMap(),allScopes=[]
  const scope=parent=>{const value={parent,owner:parent?.owner,bindings:new Map(),functions:new Map()};allScopes.push(value);return value}
  const main=scope()
  const lookup=(current,key,kind='bindings')=>{for(;current;current=current.parent)if(current[kind].has(key))return current[kind].get(key)}
  const functionOf=node=>{
    const callee=node?.callee,current=scopes.get(node)
    if(callee?.type==='Identifier')return lookup(current,callee.name,'functions')
    if(callee?.type==='MemberExpression'&&!callee.computed&&!pineNativeNamespaces.has(name(callee.object).split('.')[0])){const fn=lookup(current,callee.property.name,'functions');if(fn?.id?.isMethod)return fn}
  }
  const bind=(current,key,value,conditions)=>{let entry=current.bindings.get(key);if(!entry){entry=[];current.bindings.set(key,entry)}if(value)entry.push({value,conditions})}
  function index(node,current,conditions=[]){
    if(!node||typeof node!=='object')return
    scopes.set(node,current);guards.set(node,conditions)
    if(node.type==='FunctionDeclaration'){
      current.functions.set(node.id.name,node)
      const local=scope(current);local.owner=node;functionScopes.set(node,local)
      for(const param of node.params??[])for(const key of ids(param.left??param))bind(local,key,null,[])
      index(node.body,local,[]);return
    }
    if(node.type==='BlockStatement'){current=scope(current);scopes.set(node,current)}
    if(node.type==='VariableDeclaration')for(const declaration of node.declarations)for(const key of ids(declaration.id)){bind(current,key,declaration.init,conditions);current.bindings.get(key).valueType=declaration.varType??declaration.id.varType}
    if(node.type==='CallExpression'){
      callIds.set(node,calls.length)
      calls.push(node)
      if(name(node.callee)==='request.footprint')footprints.set(node,{id:'f'+footprints.size,routes:new Set()})
      if(/^request\.security(?:_lower_tf)?$/.test(name(node.callee)))requests.set(node,'s'+requests.size)
    }
    if(node.type==='IfStatement'){
      index(node.test,current,conditions);index(node.consequent,current,[...conditions,node.test]);index(node.alternate,current,[...conditions,node.test]);return
    }
    const next=/^(?:For|While)/.test(node.type)?[...conditions,node.test??node.end??node.to].filter(Boolean):conditions
    for(const child of children(node))index(child,current,next)
  }
  index(root,main)
  if(!footprints.size)return root
  // Record reassignments and collection mutations, including their control flow.
  function writes(node){
    if(!node||typeof node!=='object')return
    const current=scopes.get(node)
    if(node.type==='AssignmentExpression'&&node.left?.type==='Identifier')lookup(current,node.left.name)?.push({value:node.right,conditions:guards.get(node)??[]})
    if(node.type==='CallExpression'){
      const full=name(node.callee),args=node.arguments??[]
      const target=/^(?:array|matrix|map)\.(?:push|set|put|insert|unshift|concat|fill|remove|pop|shift|clear|sort|reverse)/.test(full)?args[0]:/\.(?:push|set|put|insert|unshift|concat|fill|remove|pop|shift|clear|sort|reverse)$/.test(full)?node.callee.object:undefined
      if(target?.type==='Identifier')lookup(current,target.name)?.push({value:node,conditions:guards.get(node)??[]})
    }
    for(const child of children(node))writes(child)
  }
  writes(root)
  const functionHasOutput=(fn,seen=new Set())=>{
    if(seen.has(fn))return false;seen.add(fn)
    const check=node=>{if(!node||typeof node!=='object')return false;if(node.type==='CallExpression'){if(output(name(node.callee)))return true;const nested=functionOf(node);if(nested&&functionHasOutput(nested,seen))return true}return children(node).some(check)}
    return check(fn.body)
  }
  const visited=new WeakMap(),activeFunctions=new Set()
  const mark=(node,route,environment)=>{
    if(!node||typeof node!=='object')return
    const key=route+'|'+(environment?.id??'')
    let seen=visited.get(node);if(!seen){seen=new Set();visited.set(node,seen)}if(seen.has(key))return;seen.add(key)
    for(const condition of guards.get(node)??[])mark(condition,route,environment)
    if(node.type==='Identifier'){
      const binding=lookup(scopes.get(node),node.name)
      if(environment?.params.has(binding)){const value=environment.params.get(binding);mark(value.node,route,value.environment);return}
      for(const value of binding??[]){mark(value.value,route,environment);for(const condition of value.conditions)mark(condition,route,environment)}return
    }
    if(node.type==='CallExpression'){
      if(footprints.has(node))footprints.get(node).routes.add(route+'|'+(environment?.id??''))
      const args=node.arguments??[]
      if(requests.has(node)){
        const expr=argument(args,'expression',2)
        for(const arg of args)if(arg!==expr){if(arg.type==='ObjectExpression')for(const prop of arg.properties){if(prop.key.name!=='expression')mark(prop.value,route,environment)}else mark(arg,route,environment)}
        mark(expr,route+'/'+requests.get(node),environment);return
      }
      const fn=functionOf(node)
      if(fn&&!activeFunctions.has(fn)){
        activeFunctions.add(fn)
        const local=functionScopes.get(fn),params=new Map(),next={id:(environment?.id??'')+'/u'+callIds.get(node),params}
        const actual=fn.id.isMethod&&node.callee.type==='MemberExpression'?[node.callee.object,...args]:args
        for(const [i,param] of (fn.params??[]).entries()){
          const key=(param.left??param).name,value=argument(actual,key,i)??param.right
          params.set(lookup(local,key),{node:value,environment})
        }
        const returns=body=>{if(!body||typeof body!=='object')return;if(body.type==='ReturnStatement')mark(body.argument,route,next);if(body.type==='CallExpression'){const effect=functionOf(body);if(output(name(body.callee))||effect&&functionHasOutput(effect))mark(body,route,next)}for(const child of children(body))returns(child)}
        returns(fn.body);activeFunctions.delete(fn)
      }
    }
    if(node.type==='AssignmentExpression'){mark(node.right,route,environment);return}
    for(const child of children(node))mark(child,route,environment)
  }
  const functionScopeSet=new Set(functionScopesValues(root,functionScopes))
  for(const call of calls){
    const fn=functionOf(call)
    if(!output(name(call.callee))&&!(fn&&functionHasOutput(fn)))continue
    // Calls inside functions are reached through their actual caller context.
    let current=scopes.get(call),inside=false
    for(;current;current=current.parent)if(functionScopeSet.has(current)){inside=true;break}
    if(!inside)mark(call,'root')
  }
  let pathParameter='__otFootprintPath'
  while(allScopes.some(current=>current.bindings.has(pathParameter)||current.functions.has(pathParameter)))pathParameter='_'+pathParameter
  const pathValue=current=>current?.owner?{type:'Identifier',name:pathParameter}:literal('')
  for(const fnScope of functionScopeSet)fnScope.owner.params.push({type:'Identifier',name:pathParameter,varType:'string'})
  for(const call of calls){
    const current=scopes.get(call),fn=functionOf(call)
    if(!fn)continue
    appendValue(call,pathParameter,{type:'BinaryExpression',operator:'+',left:pathValue(current),right:literal('/u'+callIds.get(call))})
  }
  for(const [node,request] of requests)append(node,'__opentrading_scope',request)
  for(const [node,entry] of footprints){append(node,'__opentrading_call',entry.id);append(node,'__opentrading_routes',JSON.stringify([...entry.routes]));appendValue(node,'__opentrading_function',pathValue(scopes.get(node)))}
  const typeOf=(node,seen=new Set())=>{
    if(node?.type==='Identifier'){
      const binding=lookup(scopes.get(node),node.name);if(!binding||seen.has(binding))return;seen.add(binding)
      return binding.valueType??binding.map(value=>typeOf(value.value,seen)).find(Boolean)
    }
    if(node?.type==='MemberExpression'&&node.computed)return typeOf(node.object,seen)
    if(node?.type==='CallExpression'){
      const full=name(node.callee)
      if(full==='request.footprint'||full==='footprint')return 'footprint'
      if(full==='volume_row'||/^footprint\.(?:poc|vah|val|get_row_by_price)$/.test(full))return 'volume_row'
      if(['poc','vah','val','get_row_by_price'].includes(node.callee?.property?.name)&&typeOf(node.callee.object,seen)==='footprint')return 'volume_row'
      const fn=functionOf(node)
      if(fn&&!seen.has(fn)){seen.add(fn);if(fn.returnType)return fn.returnType;const returns=body=>body?.type==='ReturnStatement'?typeOf(body.argument,seen):body&&typeof body==='object'?children(body).map(returns).find(Boolean):undefined;return returns(fn.body)}
    }
  }
  for(const call of calls){
    const full=name(call.callee)
    if(/^(?:footprint\.(?:buy_volume|sell_volume|total_volume|delta|poc|vah|val|get_row_by_price|rows)|volume_row\.(?:up_price|down_price|buy_volume|sell_volume|total_volume|delta|has_buy_imbalance|has_sell_imbalance))$/.test(full)){
      const [ns,method]=full.split('.'),id=argument(call.arguments,'id',0),price=argument(call.arguments,'price',1),args=[id??{type:'Identifier',name:'na'}]
      call.callee={type:'MemberExpression',object:{type:'CallExpression',callee:{type:'MemberExpression',object:{type:'Identifier',name:ns},property:{type:'Identifier',name:'__receiver'},computed:false},arguments:args,args},property:{type:'Identifier',name:method},computed:false}
      call.arguments=method==='get_row_by_price'?[price??{type:'Identifier',name:'na'}]:[];call.args=call.arguments;continue
    }
    const receiver=call.callee?.object,method=call.callee?.property?.name
    if(receiver?.type!=='MemberExpression'||!receiver.computed)continue
    const type=typeOf(receiver)
    if(!['footprint','volume_row'].includes(type))continue
    const args=[receiver]
    call.callee.object={type:'CallExpression',callee:{type:'MemberExpression',object:{type:'Identifier',name:type},property:{type:'Identifier',name:'__history'},computed:false},arguments:args,args}
  }
  return root
}
function* functionScopesValues(node,scopes){if(!node||typeof node!=='object')return;if(node.type==='FunctionDeclaration')yield scopes.get(node);for(const child of children(node))yield* functionScopesValues(child,scopes)}
