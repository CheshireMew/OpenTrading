import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const exports={}
const source=readFileSync(new URL('../src/modules/chartWorkspace/derivativesPresentation.ts',import.meta.url),'utf8')
const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
new Function('exports',code)(exports)

test('series preserve zero and gaps and exclude observations outside the selected window',()=>{
  const data={window_start:100,as_of:400,points:[{time:0,oi:3},{time:100,oi:0},{time:200},{time:300,oi:NaN},{time:400,oi:5},{time:500,oi:6}],funding:[]}
  assert.deepEqual(exports.derivativeSeries(data,'oi'),[[100,0],[200,null],[300,null],[400,5]])
})

test('settled funding is plotted only at actual settlement timestamps',()=>{
  const data={window_start:100,as_of:400,points:[],funding:[{time:100,rate_pct:9},{time:200,rate_pct:-.01},{time:400,rate_pct:0},{time:500,rate_pct:9}]}
  assert.deepEqual(exports.derivativeSeries(data,'funding_pct'),[[200,-.01],[400,0]])
})

test('flow bars exclude the preceding hour at the window anchor',()=>{
  const data={window_start:100,as_of:300,points:[{time:100,perp_delta:9},{time:200,perp_delta:0},{time:300,perp_delta:-2}],funding:[]}
  assert.deepEqual(exports.derivativeSeries(data,'perp_delta'),[[200,0],[300,-2]])
})

test('date input represents the selected local hour without introducing minutes',()=>{
  const time=new Date(2023,0,2,13,47,22).getTime()
  assert.equal(exports.localHourInput(time),'2023-01-02T13:00')
})
