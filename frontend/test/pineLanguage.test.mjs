import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
import * as syntax from '../src/modules/chartWorkspace/pineLibrarySyntax.mjs'
const exports={}
const source=fs.readFileSync(new URL('../src/modules/chartWorkspace/pineLanguage.ts',import.meta.url),'utf8')
const catalog=JSON.parse(fs.readFileSync(new URL('../src/modules/chartWorkspace/pineEditorCatalog.json',import.meta.url),'utf8'))
const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText
new Function('require','exports',code)(name=>name.endsWith('.json')?{default:catalog}:syntax,exports)
const {pineCompletions,pineCall,pineDiagnostics,pineDefinitions,pineSourceCatalog,pineSignatures,pineActiveSignature,pineSignature}=exports
const libraries={'Demo/Stats/1':'//@version=6\nlibrary("Stats")\nprivate(float n)=>n\nexport double(float n)=>private(n)*2'}

test('Pine script kind follows its declaration and ignores comments, strings and strategy orders',()=>{
  assert.equal(syntax.pineDeclarationKind('//@version=6\n// strategy("Example")\nindicator("strategy(ignored)")\nplot(close)'),'indicator')
  assert.equal(syntax.pineDeclarationKind('//@version=6\nstrategy(\n title="indicator(ignored)",overlay=true)\nstrategy.entry("L",strategy.long)'),'strategy')
  assert.equal(syntax.pineDeclarationKind('//@version=6\nlibrary("Numbers")\nexport value()=>2'),'library')
  assert.equal(syntax.pineDeclarationKind('//@version=6\n// strategy("Example")\ntext="indicator(ignored)"\nstrategy.entry("L",strategy.long)'),undefined)
  assert.equal(syntax.pineDeclarationKind('indicator("A")\nstrategy("B")'),undefined)
})

test('Pine document names use the declaration title and ignore comments, short titles and incomplete expressions',()=>{
  for(const [source,title] of [
    ['//@version=6\nindicator("BTC EMA20", shorttitle="EMA", overlay=true)','BTC EMA20'],
    ["strategy(title='趋势跟随策略', overlay=true)",'趋势跟随策略'],
    ['// indicator("Wrong")\ntext="strategy(ignored)"\nindicator(\n // before title\n "正确名称", overlay=true)','正确名称'],
    ['indicator(shorttitle="Short", max_labels_count=math.max(2,3), title="Full, title (EMA)", overlay=true)','Full, title (EMA)'],
    [String.raw`indicator("EMA \"quoted\"", overlay=true)`,'EMA "quoted"'],
    ["indicator('Trader\\'s EMA')","Trader's EMA"],
    ['library("Numbers", overlay=true)','Numbers'],
    ['indicator("A")\nstrategy("B")',undefined],
    ['indicator(shorttitle="Only a short title")',undefined],
    ['indicator(title=" ")',undefined],
    ['indicator("Unfinished"',undefined],
    ['indicator("EMA " + syminfo.ticker)',undefined],
    ['indicator(title=TITLE)',undefined],
    ['// indicator("Comment only")\nplot(close)',undefined],
  ])assert.equal(syntax.pineDeclarationTitle(source),title,source)
})

test('editor suggestions come from real runtime signatures and respect namespaces, comments and libraries',()=>{
  const names=text=>pineCompletions(text,text.length,libraries).map(entry=>entry.name)
  assert.ok(names('ta.').includes('ta.ema'));assert.equal(names('ta.').some(name=>name.startsWith('strategy.')),false)
  assert.ok(names('ta.').includes('ta.rci'));assert.ok(names('ta.').includes('ta.pivot_point_levels'))
  assert.ok(names('str.').includes('str.length'))
  assert.ok(names('strategy.closedtrades.').includes('strategy.closedtrades.profit'))
  assert.ok(names('strategy.opentrades.').includes('strategy.opentrades.entry_price'))
  assert.ok(names('strategy.risk.').includes('strategy.risk.max_position_size'))
  assert.equal(catalog.entries.find(entry=>entry.name==='strategy.closedtrades').kind,'value')
  assert.equal(catalog.entries.find(entry=>entry.name==='strategy.opentrades.capital_held').kind,'value')
  assert.deepEqual(catalog.entries.find(entry=>entry.name==='strategy.closedtrades.profit').parameters.map(p=>p.name),['trade_num'])
  assert.deepEqual(catalog.entries.find(entry=>entry.name==='strategy.risk.max_drawdown').parameters.map(p=>p.name),['value','type','alert_message'])
  assert.deepEqual(pineDiagnostics('strategy.risk.max_position_size(contracts=2)\nplot(strategy.closedtrades.profit(trade_num=0))\nplot(str.length("ABC"))'),[])
  assert.deepEqual(catalog.entries.find(entry=>entry.name==='ta.pivot_point_levels').parameters.map(p=>p.name),['type','anchor','developing'])
  assert.equal(catalog.entries.find(entry=>entry.name==='ta.rci').parameters[1].type,'simple int')
  assert.deepEqual(catalog.entries.find(entry=>entry.name==='ta.ema').parameters.map(p=>p.name),['source','length'])
  assert.deepEqual(catalog.entries.find(entry=>entry.name==='ta.macd').parameters.map(p=>p.name),['source','fastlen','slowlen','siglen'])
  assert.deepEqual(catalog.entries.find(entry=>entry.name==='ta.kc').parameters.map(p=>p.name),['series','length','mult','useTrueRange'])
  assert.deepEqual(catalog.entries.find(entry=>entry.name==='ta.tsi').parameters.map(p=>p.name),['source','short_length','long_length'])
  assert.deepEqual(catalog.entries.find(entry=>entry.name==='strategy.entry').parameters.filter(p=>!p.optional).map(p=>p.name),['id','direction'])
  assert.ok(names('import Demo/Stats/1 as stats\nstats.').includes('stats.double'))
  assert.equal(names('import Demo/Stats/1 as stats\nstats.').includes('stats.private'),false)
  assert.deepEqual(names('// ta.'),[]);assert.deepEqual(names('s="ta.'),[])
  assert.ok(pineSourceCatalog('import Demo/Stats/1 as stats',libraries).some(entry=>entry.name==='stats.double'&&entry.parameters[0].name==='n'))
})

test('parameter context counts nested calls and tuples, ignores quoted commas, and identifies named arguments',()=>{
  const nested='ta.ema(math.avg(open,close),';assert.equal(pineCall(nested,nested.length).parameter,1)
  const source='request.security("BINANCE:BTCUSDT", "60", [open, high], currency = '
  const context=pineCall(source,source.length)
  assert.equal(context.name,'request.security');assert.equal(context.parameter,3);assert.equal(context.named,'currency')
  const quoted='plot("text,ignored", color.new(color.red,';assert.equal(pineCall(quoted,quoted.length).name,'color.new')
})

test('TA suggestions and signature help distinguish implicit sources, tuple overloads and named parameters',()=>{
  const shapes=name=>pineSignatures(catalog.entries.find(entry=>entry.name===name)).map(fields=>fields.map(p=>p.name))
  assert.deepEqual(shapes('ta.highest'),[['length'],['source','length']])
  assert.deepEqual(shapes('ta.pivothigh'),[['leftbars','rightbars'],['source','leftbars','rightbars']])
  assert.deepEqual(shapes('ta.vwap'),[['source'],['source','anchor'],['source','anchor','stdev_mult']])
  for(const [source,index] of [['ta.highest(',0],['ta.highest(close,',1],['ta.pivothigh(1,',0],['ta.pivothigh(source=close, leftbars=',1],['ta.vwap(close, bar_index==1,',2]]){
    const call=pineCall(source,source.length),entry=catalog.entries.find(entry=>entry.name===call.name)
    assert.equal(pineActiveSignature(entry,call),index,source)
  }
  const source='ta.vwap(close,stdev_',suggestions=pineCompletions(source,source.length)
  assert.ok(suggestions.some(entry=>entry.name==='stdev_mult = '))
  assert.equal(pineCall('ta.vwap(close,bar_index==1',25).named,undefined)
  const alma=catalog.entries.find(entry=>entry.name==='ta.alma')
  assert.ok(alma.parameters.at(-1).optional);assert.match(pineSignature(alma),/floor\?/)
})

test('editor diagnoses misspelled native/library calls and preserves user functions, UDT methods and source locations',()=>{
  const source='//@version=6\nimport Demo/Stats/1 as stats\nindicator("T")\ndouble(float n)=>n*2\nx = ta.sma(close,2)\ny = double(x)\nplot(stats.double(y))\n// ta.missing(close)\nlabelText="stats.missing()"\nunknownValue=ta.this_is_missing(close)\nplot(stats.missing())'
  const issues=pineDiagnostics(source,libraries)
  assert.deepEqual(issues.map(issue=>[issue.line,issue.name]),[[10,'ta.this_is_missing'],[11,'stats.missing']])
  assert.equal(pineDefinitions(source).find(entry=>entry.name==='x').column,1)
  assert.equal(pineDefinitions(source).find(entry=>entry.name==='double').line,4)
  assert.deepEqual(pineDiagnostics('//@version=6\nindicator("T")\ntype Counter\n    float value=0\nvar Counter c=Counter.new()\nplot(c.value)'),[])
})
