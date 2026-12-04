// Regenerate from the installed, pinned runtime. No network or market data.
import fs from 'node:fs'
import {PINE_TA_SIGNATURES} from '../src/modules/chartWorkspace/pineTaSignatures.mjs'
import {installPineTaCompat} from '../src/modules/chartWorkspace/pineTaCompat.mjs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import ts from 'typescript'
import {Context,INDICATOR_PROPS,STRATEGY_PROPS} from 'pinets'
import {installPineBrokerCompat,PINE_STRATEGY_SIGNATURES} from '../src/modules/chartWorkspace/pineBrokerCompat.mjs'
import {installPineCurrencyCompat} from '../src/modules/chartWorkspace/pineCurrencyCompat.mjs'
import {installPineDataCompat} from '../src/modules/chartWorkspace/pineDataCompat.mjs'
import {installPineSeedCompat} from '../src/modules/chartWorkspace/pineSeedCompat.mjs'

const root=new URL('../node_modules/pinets/',import.meta.url),version=JSON.parse(fs.readFileSync(new URL('package.json',root))).version
if(version!=='0.9.34')throw Error('Regenerate and validate the Pine editor catalog before upgrading PineTS')
const folder=new URL('dist/types/namespaces/',root),files=[]
function walk(dir){for(const item of fs.readdirSync(dir,{withFileTypes:true})){const name=path.join(dir,item.name);if(item.isDirectory())walk(name);else if(item.name.endsWith('.d.ts'))files.push(name)}}
walk(fileURLToPath(folder))
const program=ts.createProgram(files,{skipLibCheck:true,target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.NodeNext,moduleResolution:ts.ModuleResolutionKind.NodeNext})
const checker=program.getTypeChecker(),classes=new Map(),factories=new Map()
const fileSet=new Set(files.map(file=>file.replaceAll('\\','/').toLowerCase()))
for(const file of program.getSourceFiles())if(fileSet.has(file.fileName.replaceAll('\\','/').toLowerCase()))for(const node of file.statements){
  if(ts.isClassDeclaration(node)&&node.name)classes.set(node.name.text,checker.getTypeAtLocation(node))
  if(ts.isFunctionDeclaration(node)&&node.name&&node.type&&ts.isFunctionTypeNode(node.type))factories.set(file.fileName.replaceAll('\\','/').toLowerCase(),node.type)
}
const names={input:'Input',ta:'TechnicalAnalysis',math:'PineMath',request:'PineRequest',array:'PineArray',map:'PineMap',matrix:'PineMatrix',ticker:'Ticker',strategy:'Strategy',timeframe:'Timeframe',barstate:'Barstate',session:'Session',log:'Log',runtime:'Runtime',str:'Str',line:'LineHelper',label:'LabelHelper',box:'BoxHelper',table:'TableHelper',polyline:'PolylineHelper',linefill:'LinefillHelper',color:'Color',chart:'Chart'}
function parameters(node){return node.parameters.filter(p=>!['context','_callId','callId'].includes(p.name.getText())).map(p=>({name:p.name.getText().replace(/^_+/,'').replace(/^(period|length)$/,'length'),type:p.type?.getText().replace(/\bany\b/g,'series')??'series',optional:!!p.questionToken||!!p.dotDotDotToken,rest:!!p.dotDotDotToken}))}
function declared(name){
  if(name.split('.').length!==2)return
  const [ns,member]=name.split('.'),file=files.find(file=>file.replaceAll('\\','/').endsWith(`/namespaces/${ns}/methods/${member}.d.ts`))
  if(file&&factories.has(file.replaceAll('\\','/').toLowerCase()))return parameters(factories.get(file.replaceAll('\\','/').toLowerCase()))
  const type=classes.get(names[ns]),property=type?.getProperty(member)
  if(property){const declaration=property.valueDeclaration??property.declarations?.[0],value=declaration&&checker.getTypeOfSymbolAtLocation(property,declaration),signature=value?.getCallSignatures()[0],node=signature?.getDeclaration();if(node?.parameters)return parameters(node)}
}
const upstream=fs.readFileSync(new URL('dist/pinets.min.es.js',root),'utf8'),ast=ts.createSourceFile('pinets.js',upstream,ts.ScriptTarget.ESNext,true,ts.ScriptKind.JS)
const arrays=new Map(),functions=new Map()
for(const node of ast.statements){
  if(ts.isVariableStatement(node))for(const declaration of node.declarationList.declarations)if(ts.isIdentifier(declaration.name)&&declaration.initializer&&ts.isArrayLiteralExpression(declaration.initializer)&&declaration.initializer.elements.length){
    const values=declaration.initializer.elements
    if(values.every(ts.isStringLiteral))arrays.set(declaration.name.text,values.map(e=>e.text))
    else if(values.every(v=>ts.isArrayLiteralExpression(v)&&v.elements.every(ts.isStringLiteral)))arrays.set(declaration.name.text,[...values].sort((a,b)=>b.elements.length-a.elements.length)[0].elements.map(e=>e.text))
  }
  if(ts.isFunctionDeclaration(node)&&node.name)functions.set(node.name.text,node.getText(ast))
}
function argumentNames(source,seen=new Set(),depth=0){
  if(depth>2)return
  for(const match of source.matchAll(/\b\w+\(\w+,([A-Za-z_$]\w*),([A-Za-z_$]\w*)\)/g))for(const candidate of match.slice(1)){const names=arrays.get(candidate);if(names?.every(name=>/^[A-Za-z_]\w*$/.test(name)))return names}
  for(const match of source.matchAll(/\b([A-Za-z_$]\w*)\(/g))if(!seen.has(match[1])&&functions.has(match[1])){seen.add(match[1]);const found=argumentNames(functions.get(match[1]),seen,depth+1);if(found)return found}
}
const context=new Context({marketData:[],source:[],tickerId:'CATALOG',timeframe:'1',limit:0,inputs:{}})
context.pine.syminfo={currency:'USD',pointvalue:1}
const entries=new Map(),ignored=new Set(['constructor','prototype','name','arguments','caller','context','param','any','syncToPlot','rollbackFromBar','setLive','toString','valueOf','setDataVersion','isSecondaryContext'])
function visit(value,prefix='',depth=0){
  const descriptors=Object.getOwnPropertyDescriptors(value)
  for(let prototype=Object.getPrototypeOf(value);prototype&&prototype!==Object.prototype&&prototype!==Function.prototype;prototype=Object.getPrototypeOf(prototype))for(const [key,d] of Object.entries(Object.getOwnPropertyDescriptors(prototype)))descriptors[key]??=d
  for(const [key,d] of Object.entries(descriptors)){
    if(ignored.has(key)||key==='length'&&typeof d.value!=='function'||key.startsWith('_')||/^\d+$/.test(key)||!/^\w+$/.test(key))continue
    const name=prefix?prefix+'.'+key:key,object=d.value,call=typeof object==='function'?object:object&&Object.getOwnPropertyDescriptor(object,'any')?.value
    let params=typeof call==='function'?declared(name):undefined
    const previous=entries.get(name)?.parameters
    if(previous&&(!params?.length||params.every(p=>p.rest)))params=previous
    if(typeof call==='function'&&(!params?.length||params.every(p=>p.rest))){const unbound=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(value),key)?.value,fields=argumentNames(String(typeof unbound==='function'?unbound:call));if(fields)params=fields.map((name,i)=>({name,type:'series',optional:i>0}))}
    const kind=typeof call==='function'?'function':d.get||object==null||!['object','function'].includes(typeof object)?'value':'namespace'
    entries.set(name,{name,kind,...kind==='function'?{parameters:params??[{name:'args',type:'series',rest:true,optional:true}]}:{}})
    if(depth<2&&object&&['object','function'].includes(typeof object))visit(object,name,depth+1)
  }
}
visit(context.pine)
context.data.close=context.pine.ta.param([],undefined,'__catalogSeries')
installPineTaCompat(context);installPineBrokerCompat(context);installPineCurrencyCompat(context);installPineDataCompat(context);installPineSeedCompat(context)
visit(context.pine)
for(const namespace of ['closedtrades','opentrades','risk']){
  if(namespace==='risk')visit(context.pine.strategy[namespace](),'strategy.'+namespace,2)
  entries.set('strategy.'+namespace,{name:'strategy.'+namespace,kind:namespace==='risk'?'namespace':'value'})
}
for(const [name,parameters] of Object.entries(PINE_STRATEGY_SIGNATURES))entries.set(name,{name,kind:'function',parameters})
for(const name of ['open','high','low','close','volume','hl2','hlc3','ohlc4','hlcc4','na'])entries.set(name,{name,kind:'value'})
for(const [name,props] of [['indicator',INDICATOR_PROPS],['strategy',STRATEGY_PROPS]])entries.set(name,{name,kind:'function',parameters:props.map(p=>({name:p.name,type:p.type,optional:p.name!=='title'}))})
for(const [name,count] of Object.entries({'strategy.entry':2,'strategy.order':2,'strategy.exit':1,'strategy.close':1,'strategy.cancel':1,'strategy.close_all':0,'strategy.cancel_all':0,'request.security':3,'request.security_lower_tf':3})){
  const entry=entries.get(name);if(entry?.parameters&&!entry.parameters.every(p=>p.rest))entry.parameters.forEach((p,i)=>{p.optional=i>=count})
}
// Host request adapters declare the same positional/named argument order.
// Host TA adapters use Pine names, which can differ from upstream JS names.
for(const [name,forms] of Object.entries(PINE_TA_SIGNATURES)){
  const entry=entries.get(name)
  if(entry?.kind!=='function')throw Error('Revalidate Pine TA catalog: '+name)
  const overloads=forms.map(fields=>fields.map(field=>({...field,type:field.type??'series'})))
  entry.parameters=overloads[0]
  if(overloads.length>1)entry.overloads=overloads
}
for(const [method,fields] of Object.entries({financial:'symbol financial_id period gaps ignore_invalid_symbol currency',economic:'country_code field gaps ignore_invalid_symbol',dividends:'ticker field gaps lookahead ignore_invalid_symbol currency',earnings:'ticker field gaps lookahead ignore_invalid_symbol currency',splits:'ticker field gaps lookahead ignore_invalid_symbol',seed:'source symbol expression ignore_invalid_symbol calc_bars_count',currency_rate:'from to ignore_invalid_currency'}))entries.set('request.'+method,{name:'request.'+method,kind:'function',parameters:fields.split(' ').map((name,i)=>({name,type:'series',optional:i>=(['financial','seed'].includes(method)?3:2)}))})
entries.set('library',{name:'library',kind:'function',parameters:[{name:'title',type:'string',optional:false},{name:'overlay',type:'bool',optional:true},{name:'dynamic_requests',type:'bool',optional:true}]})
entries.set('na',{name:'na',kind:'function',parameters:[{name:'source',type:'series',optional:false}]})
entries.set('request.footprint',{name:'request.footprint',kind:'function',parameters:[{name:'ticks_per_row',type:'simple int',optional:false},{name:'va_percent',type:'simple float',optional:true},{name:'imbalance_percent',type:'simple float',optional:true}]})
for(const [ns,methods] of Object.entries({footprint:['buy_volume','sell_volume','total_volume','delta','poc','vah','val','get_row_by_price','rows'],volume_row:['up_price','down_price','buy_volume','sell_volume','total_volume','delta','has_buy_imbalance','has_sell_imbalance']})){
  entries.set(ns,{name:ns,kind:'namespace'})
  for(const method of methods)entries.set(ns+'.'+method,{name:ns+'.'+method,kind:'function',parameters:[{name:'id',type:ns,optional:false},...(method==='get_row_by_price'?[{name:'price',type:'series float',optional:false}]:[])]})
}
const provider=ts.createSourceFile('IProvider.d.ts',fs.readFileSync(new URL('dist/types/marketData/IProvider.d.ts',root),'utf8'),ts.ScriptTarget.ESNext,true)
for(const node of provider.statements)if(ts.isTypeAliasDeclaration(node)&&node.name.text==='ISymbolInfo'&&ts.isTypeLiteralNode(node.type))for(const member of node.type.members)if(member.name){const name='syminfo.'+member.name.getText();entries.set(name,{name,kind:'value'})}
const output=JSON.stringify({version:1,engine:version,entries:[...entries.values()].sort((a,b)=>a.name.localeCompare(b.name))},null,2)+'\n'
const destination=new URL('../src/modules/chartWorkspace/pineEditorCatalog.json',import.meta.url)
if(!fs.existsSync(destination)||fs.readFileSync(destination,'utf8')!==output)fs.writeFileSync(destination,output)
console.log(`Pine editor catalog: ${entries.size} entries, ${Buffer.byteLength(output)} bytes`)
