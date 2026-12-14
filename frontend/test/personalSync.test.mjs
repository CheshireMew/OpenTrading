import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {randomBytes} from 'node:crypto'
import ts from 'typescript'

function module(name){
  const exports={},source=fs.readFileSync(new URL('../src/modules/personal/'+name+'.ts',import.meta.url),'utf8')
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
  new Function('exports',code)(exports)
  return exports
}
const codec=module('personalSyncCrypto'),{mergeSyncObjects}=module('personalSyncMerge')
const ref=(hash,origin='remote')=>({hash,origin,parts:hash?['f'.repeat(64)]:[],rawBytes:hash?10:0})
const fork=(key,hash)=>key+'-conflict-'+hash

test('a crash after committing a remote edit fork cannot delete the unseen copy on retry',()=>{
  const base={layout:'old'}, deleted=new Set(['layout'])
  const {conflicts:[{copy}]}=mergeSyncObjects(base,{},{layout:ref('edit')},'here',fork,deleted)
  const remote={layout:ref(null,'here'),[copy]:ref('forked','here')}
  for(const retry of [mergeSyncObjects(base,{},remote,'here',fork,deleted),mergeSyncObjects({},{},remote,'here',fork)]){
    assert.equal(retry.choices.layout.hash,null)
    assert.equal(retry.choices[copy].source,'remote')
    assert.equal(retry.choices[copy].hash,'forked')
  }
  assert.equal(mergeSyncObjects({[copy]:'forked'},{},remote,'here',fork,new Set([copy])).choices[copy].hash,null)
})

test('pairing derives separate authentication and encryption keys and rejects a wrong pairing secret',async()=>{
  const connection=codec.createSyncConnection(),code=codec.syncConnectionCode(connection),parsed=codec.parseSyncConnection(code)
  assert.deepEqual(parsed,connection)
  const left=await codec.syncKeys(connection),right=await codec.syncKeys(parsed)
  assert.equal(left.authorization,right.authorization);assert.notEqual(left.authorization,connection.secret)
  const value={format:'opentrading-sync',version:1,objects:{'layout:one':ref('a'.repeat(64))}}
  const packed=await codec.sealSyncManifest(left,value)
  assert.ok(!packed.includes('layout'));assert.deepEqual(await codec.openSyncManifest(right,packed),value)
  const wrong=await codec.syncKeys({...connection,secret:codec.createSyncConnection().secret})
  await assert.rejects(codec.openSyncManifest(wrong,packed),/syncInvalidData/)
  assert.throws(()=>codec.parseSyncConnection('ot1.bad.code'),/syncInvalidCode/)
  const tampered=codec.decodeSyncBytes(packed);tampered[20]^=1
  await assert.rejects(codec.openSyncManifest(left,codec.encodeSyncBytes(tampered)),/syncInvalidData/)
})

test('large unicode objects use bounded encrypted chunks and verify every chunk and final content',async()=>{
  const keys=await codec.syncKeys(codec.createSyncConnection())
  const value={name:'中文脚本与图表',source:randomBytes(850000).toString('base64'),nested:{b:2,a:1}}
  const packed=await codec.packSyncObject(keys,'scripts/example',value,'device-a')
  assert.ok(packed.reference.parts.length>3)
  for(const bytes of packed.blobs.values())assert.ok(codec.decodeSyncBytes(bytes).length<=codec.SYNC_CHUNK_BYTES+28)
  const read=async id=>packed.blobs.get(id)
  assert.deepEqual(await codec.unpackSyncObject(keys,'scripts/example',packed.reference,read),value)
  assert.equal(await codec.syncValueHash(value),await codec.syncValueHash({...value,nested:{a:1,b:2}}))
  await assert.rejects(codec.unpackSyncObject(keys,'scripts/another',packed.reference,read),/syncInvalidData/)
  await assert.rejects(codec.unpackSyncObject(keys,'scripts/example',{...packed.reference,rawBytes:10},read),/syncInvalidData/)
  const modified=codec.decodeSyncBytes(packed.blobs.values().next().value);modified[0]^=1
  await assert.rejects(codec.unpackSyncObject(keys,'scripts/example',packed.reference,async()=>codec.encodeSyncBytes(modified)),/syncInvalidData/)
})

test('parallel edits to different objects merge without losing either edit or inventing conflicts',()=>{
  const result=mergeSyncObjects({layout:'old-layout',script:'old-script'},{layout:'local-layout',script:'old-script'},
    {layout:ref('old-layout'),script:ref('remote-script')},'here',fork)
  assert.equal(result.choices.layout.source,'local');assert.equal(result.choices.layout.hash,'local-layout')
  assert.equal(result.choices.script.source,'remote');assert.equal(result.choices.script.hash,'remote-script')
  assert.deepEqual(result.conflicts,[])
})

test('a concurrent edit survives as a stable conflict copy while deletion keeps the original deleted',()=>{
  const edited=mergeSyncObjects({layout:'old'},{layout:'local'},{layout:ref('remote')},'here',fork)
  assert.equal(edited.choices.layout.hash,'remote');assert.equal(edited.choices['layout-conflict-local'].hash,'local')
  const deleted=mergeSyncObjects({layout:'old'},{},{layout:ref('remote')},'here',fork)
  assert.equal(deleted.choices.layout.source,'deleted');assert.equal(deleted.choices['layout-conflict-remote'].source,'remote')
  const stale=mergeSyncObjects({layout:'old'},{layout:'local'},{layout:ref(null)},'here',fork)
  assert.equal(stale.choices.layout.hash,null);assert.equal(stale.choices['layout-conflict-local'].hash,'local')
  const removedCopy=mergeSyncObjects({layout:'old','layout-conflict-local':'local'},{layout:'local'},
    {layout:ref('remote'),'layout-conflict-local':ref(null)},'here',fork)
  assert.equal(removedCopy.choices['layout-conflict-local'].hash,null)
})

test('a returning device cannot resurrect a prior deletion and replaying an acknowledged upload does not fork it',()=>{
  const returning=mergeSyncObjects({},{layout:'old'},{layout:ref(null)},'here',fork)
  assert.equal(returning.choices.layout.hash,null);assert.equal(returning.choices['layout-conflict-old'].hash,'old')
  const localDelete=mergeSyncObjects({},{},{layout:ref('remote')},'here',fork,new Set(['layout']))
  assert.equal(localDelete.choices.layout.hash,null);assert.equal(localDelete.choices['layout-conflict-remote'].hash,'remote')
  const restarted=mergeSyncObjects({layout:'old'},{layout:'newer'},{layout:ref('uploaded','here')},'here',fork)
  assert.equal(restarted.choices.layout.hash,'newer');assert.deepEqual(restarted.conflicts,[])
})
