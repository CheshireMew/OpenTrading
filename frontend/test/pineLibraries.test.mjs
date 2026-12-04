import test from 'node:test'
import assert from 'node:assert/strict'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {Indicator,PineTS} from 'pinets'
import {setPineLibrarySources} from '../src/modules/chartWorkspace/pineLibraries.mjs'
import {setPineSymbolCatalog} from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
import {PineEngine} from '@luxalgo/vela-pinets'

const start=Date.UTC(2026,0,5),day=86400000
const symbol={id:'binance:spot:TESTUSD',symbol:'TESTUSD',name:'Test',exchange:'binance',market:'spot',currency:'USD',timezone:'Etc/UTC',session:'24x7',timeframes:['1d'],metadata:{mintick:.01,pointvalue:1,mincontract:1}}
const bars=[100,100,110,120,130].map((price,index)=>({time:start+index*day,closeTime:start+(index+1)*day,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true}))
const hash=value=>JSON.stringify(value)
const run=(body,libraries)=>runPineComputation({source:'//@version=6\nstrategy("Libraries",initial_capital=1000)\n'+body,request:{symbol:symbol.id,timeframe:'1d',start,end:start+5*day,inputs:{},props:{},libraries},symbol,bars,frozen:true,series:{}},{hash})

test('versioned libraries preserve private helpers, parameter shadows and original source snapshots',async()=>{
  const libraries={
    'Demo/Numbers/1':'//@version=6\nlibrary("Numbers")\nfloat factor=2.0\nhelper(float value)=>value*factor\nexport scale(float value,float factor=3.0)=>helper(value)+factor\nplot(close,"Library demo must not run")',
    'Demo/Numbers/2':'//@version=6\nlibrary("Numbers")\nexport scale(float value,float factor=3.0)=>value*10.0+factor',
  }
  const result=await run(`import Demo/Numbers/1 as a
import Demo/Numbers/2 as b
if bar_index==0 and a.scale(value=2.0,factor=4.0)==8 and b.scale(2.0)==23
    strategy.entry("L",strategy.long,qty=1)
if bar_index==3
    strategy.close("L")`,libraries)
  assert.equal(result.trades.length,1);assert.equal(result.summary.netprofit,30)
  assert.deepEqual(result.provenance.libraries.map(item=>item.id),Object.keys(libraries))
  assert.ok(result.provenance.source_bundle_hash.includes('Numbers/1'))
})

test('libraries import dependencies and exported enums, constants, types and methods',async()=>{
  const libraries={
    'Demo/Base/1':'//@version=6\nlibrary("Base")\nexport const float SCALE=2.0\nexport twice(float value)=>value*SCALE',
    'Demo/Points/1':`//@version=6
library("Points")
import Demo/Base/1
export enum Side
    up
    down
export type Point
    float value=0.0
export method add(Point self,float delta)=>
    self.value+=Base.twice(delta)
    self
export make(float value)=>Point.new(value)`,
  }
  const result=await run(`import Demo/Points/1 as p
point=p.make(1.0)
point.add(2.0)
if bar_index==0 and point.value==5 and p.Side.up!=p.Side.down
    strategy.entry("L",strategy.long,qty=1)`,libraries)
  assert.equal(result.open_trades.length,1)
})

test('libraries reject cycles, missing versions, private access and global input dependencies',async()=>{
  const source='import Demo/Numbers/1 as n\nplot(n.value())'
  await assert.rejects(()=>run(source,{}),/Demo\/Numbers\/1/)
  await assert.rejects(()=>run(source,{'Demo/Numbers/1':'//@version=6\nlibrary("Numbers")\nprivate()=>1\nexport other()=>2'}),/没有导出 value/)
  await assert.rejects(()=>run(source,{
    'Demo/Numbers/1':'//@version=6\nlibrary("Numbers")\nimport Demo/More/1\nexport value()=>More.value()',
    'Demo/More/1':'//@version=6\nlibrary("More")\nimport Demo/Numbers/1\nexport value()=>Numbers.value()',
  }),/循环依赖/)
  await assert.rejects(()=>run(source,{'Demo/Numbers/1':'//@version=6\nlibrary("Numbers")\nlength=input.int(2)\nexport value()=>length'}),/不能依赖 input/)
})

test('two libraries may export the same method name for distinct types and preserve overloads',async()=>{
  const library=name=>`//@version=6
library("${name}")
export type Point
    float value=0.0
export method add(Point self,float delta)=>
    self.value+=delta
    self
export scale(int value)=>value*2
export scale(float value)=>value*3.0`
  const result=await run(`import Demo/First/1 as a
import Demo/Second/1 as b
a.Point first=a.Point.new(1.0)
b.Point second=b.Point.new(10.0)
first.add(2.0)
second.add(4.0)
if bar_index==0 and first.value==3 and second.value==14 and a.scale(2)==4 and b.scale(2.0)==6
    strategy.entry("L",strategy.long,qty=1)`,{'Demo/First/1':library('First'),'Demo/Second/1':library('Second')})
  assert.equal(result.open_trades.length,1)
})

test('import aliases may be shadowed by local parameters without rewriting field names or strings',async()=>{
  const result=await run(`import Demo/Values/1 as values
type Point
    float secret=3.0
read(Point values)=>values.secret
const string message="values.secret"
p=Point.new()
if bar_index==0 and read(p)==3 and message=="values.secret" and values.value()==2
    strategy.entry("L",strategy.long,qty=1)`,{'Demo/Values/1':'//@version=6\nlibrary("Values")\nprivate()=>1\nexport value()=>2'})
  assert.equal(result.open_trades.length,1)
})

test('an already prepared indicator retains its captured library version after another compilation changes the catalog',async()=>{
  const original='//@version=6\nlibrary("Values")\nexport value()=>2'
  setPineLibrarySources({'Demo/Values/1':original})
  const indicator=new Indicator('//@version=6\nindicator("Frozen library")\nimport Demo/Values/1 as v\nplot(v.value(),"value")')
  indicator.prepare()
  setPineLibrarySources({});setPineSymbolCatalog([])
  const result=await new PineTS({getMarketData:async()=>bars.map(bar=>({...bar,openTime:bar.time})),getSymbolInfo:async()=>({...symbol.metadata,currency:'USD',timezone:'Etc/UTC'})},'TEST','D').run(indicator)
  assert.equal(result.plots.value.data.at(-1).value,2)
})

test('library UDT varip fields retain tick updates while ordinary fields roll back',async(t)=>{
  const source=`//@version=6
library("Counter")
export type State
    int bars=0
    varip int ticks=0
export method update(State self)=>
    self.bars+=1
    self.ticks+=1
    self`
  setPineLibrarySources({'Demo/Counter/1':source});setPineSymbolCatalog([])
  const engine=new PineEngine(),prepared=await engine.prepare('//@version=6\nindicator("Library ticks")\nimport Demo/Counter/1 as c\nvar c.State state=c.State.new()\nstate.update()\nplot(state.bars,"bars")\nplot(state.ticks,"ticks")','library-ticks')
  const now=Math.floor(Date.now()/60000)*60000
  t.mock.method(Date,'now',()=>now+30000)
  const ticks=Array.from({length:5},(_,index)=>({time:now-(4-index)*60000,open:100,high:103,low:98,close:101,volume:1}))
  let session,deliver,fail
  const next=()=>new Promise((resolve,reject)=>{deliver=resolve;fail=reject})
  let pending=next(),timer=setTimeout(()=>fail(new Error('Library live state did not settle')),5000)
  const read=model=>Object.fromEntries(model.series.map(series=>[series.title,series.points.at(-1).value]))
  try{
    session=engine.execute({prepared,bars:ticks,getBars:()=>ticks,market:{symbol:'TEST',timeframe:'1',symbolInfo:{...symbol.metadata,currency:'USD',timezone:'Etc/UTC',session:'24x7'}},mode:'live'},
      {onModel:model=>deliver(model),onError:error=>fail(error)})
    assert.deepEqual(read(await pending),{bars:5,ticks:5})
    await new Promise(resolve=>setTimeout(resolve,10))
    pending=next();ticks[4]={...ticks[4],close:102};session.notifyBars()
    assert.deepEqual(read(await pending),{bars:5,ticks:6})
  }finally{clearTimeout(timer);session?.stop();setPineLibrarySources({})}
})
