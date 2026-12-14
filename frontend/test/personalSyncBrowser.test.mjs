import test,{before,after} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {mkdir} from 'node:fs/promises'
import {readFileSync,existsSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'

const enabled=!!process.env.OPENTRADING_TEST_BROWSER&&process.env.OPENTRADING_TEST_COLLECT!=='1'
const options={timeout:60000,skip:!enabled}
const project=fileURLToPath(new URL('../../',import.meta.url)),root=project+'/.runtime/tests/personal-sync-browser-20261204'
let session,server
before(async()=>{
  if(!enabled)return
  await mkdir(root,{recursive:true})
  const python=process.env.OPENTRADING_PYTHON?.trim()||['venv','.venv'].map(name=>path.join(project,name,process.platform==='win32'?'Scripts/python.exe':'bin/python')).find(candidate=>existsSync(candidate))
  if(!python)throw Error('Set OPENTRADING_PYTHON or create a local Python environment for the sync browser tests')
  server=spawn(python,['-B','-m','test.helpers.personal_sync_server',root],{cwd:project,windowsHide:true,stdio:['ignore','pipe','pipe']})
  let errors='',output=''
  server.stderr.on('data',value=>{errors+=String(value)})
  const port=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Sync test API did not start: '+errors.slice(-2000))),20000)
    server.once('error',error=>{clearTimeout(timer);reject(error)})
    server.once('exit',code=>{clearTimeout(timer);reject(Error('Sync test API exited '+code+': '+errors.slice(-2000)))})
    server.stdout.on('data',value=>{output+=String(value);if(output.includes('\n')){clearTimeout(timer);resolve(JSON.parse(output.split('\n')[0]).port)}})
  })
  session=await browserSession({preferProxy:true,proxy:{'/api':{target:'http://127.0.0.1:'+port,changeOrigin:true}}})
})
after(async()=>{await session?.close();server?.kill()})
const run=(view,scenario,input)=>view.evaluate('return ('+scenario.toString()+')(input)',input)

async function page(context){
  const value=await session.page(context??await session.context())
  await run(value,async()=>{
    const {createApp,h,nextTick}=await import('/test/helpers/vuePage.ts')
    const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN'
    const Settings=(await import('/src/components/chartWorkspace/PersonalSyncSettings.vue')).default
    const sync=await import('/src/modules/personal/personalSync.ts'),{chartApi}=await import('/src/modules/chartWorkspace/api.ts')
    const {cw}=await import('/src/modules/chartWorkspace/locale.ts')
    const app=createApp({render:()=>h(Settings)}).use(i18n);app.mount(document.querySelector('#app'))
    const wait=async check=>{const until=performance.now()+8000;while(!check()){if(performance.now()>until)throw Error('Sync UI did not settle: '+sync.personalSyncError.value+' / '+document.body.innerText);await new Promise(resolve=>setTimeout(resolve,10))}}
    const click=key=>{const button=[...document.querySelectorAll('button')].find(node=>node.textContent.trim()===cw(key));if(!button)throw Error('Missing '+key);button.click()}
    window.fixture={sync,chartApi,cw,app,wait,click,nextTick}
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{window.copiedSyncCode=value}}})
    await nextTick()
  })
  return value
}
async function close(view){await run(view,async()=>{fixture.sync.stopPersonalSync();fixture.app.unmount()}).catch(()=>{});await view.close()}
const contents=view=>run(view,async()=>{
  if(fixture.sync.personalSyncError.value)throw Error(fixture.sync.personalSyncError.value)
  return (await fixture.chartApi.documents('scripts')).filter(doc=>!doc.readonly).map(doc=>({id:doc.id,source:doc.data.source})).sort((a,b)=>a.id.localeCompare(b.id))
})

test('the settings connect two real browser stores through the encrypted API and preserve data when disconnected or deleted',options,async()=>{
  const left=await page(),right=await page()
  try{
    const code=await run(left,async()=>{
      const {chartApi,click,wait,sync}=fixture
      const initial=await chartApi.document('watchlists','default')
      await chartApi.save('watchlists','default',{name:initial.name,data:{...initial.data,symbols:['binance:spot:BTCUSDT']},expected_version:initial.version})
      await chartApi.save('scripts','cross-device',{name:'Cross-device',data:{source:'//@version=6\nindicator("OPENTRADING_SYNC_SECRET_SCRIPT")\nplot(close)'},expected_version:0})
      await chartApi.save('watchlists','watch',{name:'Shared watchlist',data:{symbols:['binance:spot:BTCUSDT']},expected_version:0})
      await chartApi.save('layouts','layout',{name:'Shared chart',data:{watchlistId:'watch',state:{charts:[{drawings:[{id:'line',anchors:[{time:1000,price:10},{time:2000,price:20}]}]}]}},expected_version:0})
      localStorage.setItem('opentrading.chart.periods',JSON.stringify({version:1,custom:['7m'],favorites:['7m']}))
      click('syncCreate');await wait(()=>!!sync.personalSyncConnection.value?.lastAt&&!sync.personalSyncBusy.value&&[...document.querySelectorAll('#settings-personal-sync button')].every(button=>!button.disabled));await fixture.nextTick()
      if(sync.personalSyncError.value)throw Error(sync.personalSyncError.value)
      click('syncCopyCode');await wait(()=>!!window.copiedSyncCode);return window.copiedSyncCode
    })
    const result=await run(right,async code=>{
      const periods=await import('/src/modules/chartWorkspace/customPeriods.ts')
      const {click,nextTick,wait,sync,chartApi}=fixture
      click('syncJoin');await nextTick();const form=document.querySelector('#settings-personal-sync form'),field=form.querySelector('input')
      field.value=code;field.dispatchEvent(new Event('input',{bubbles:true}));form.requestSubmit()
      await wait(()=>!!sync.personalSyncConnection.value?.lastAt&&!sync.personalSyncBusy.value&&[...document.querySelectorAll('#settings-personal-sync button')].every(button=>!button.disabled));await nextTick()
      if(sync.personalSyncError.value)throw Error(sync.personalSyncError.value)
      return {scripts:(await chartApi.documents('scripts')).filter(doc=>!doc.readonly).map(doc=>doc.data.source),layout:(await chartApi.document('layouts','layout')).data,
        periods:periods.periodSettings.value,visible:document.querySelector('#settings-personal-sync').textContent,
        defaults:(await chartApi.document('watchlists','default')).data.symbols,spuriousCopies:(await chartApi.documents('watchlists')).filter(doc=>doc.name.includes('同步冲突副本')).length}
    },code)
    assert.ok(result.scripts.some(source=>source.includes('OPENTRADING_SYNC_SECRET_SCRIPT')))
    assert.equal(result.layout.watchlistId,'watch');assert.equal(result.layout.state.charts[0].drawings[0].anchors[1].price,20)
    assert.deepEqual(result.periods,{version:1,custom:['7m'],favorites:['7m']});assert.ok(result.visible.includes('已同步'))
    assert.deepEqual(result.defaults,['binance:spot:BTCUSDT']);assert.equal(result.spuriousCopies,0)
    const bytes=Buffer.concat(['personal-sync.sqlite3','personal-sync.sqlite3-wal'].filter(name=>existsSync(root+'/'+name)).map(name=>readFileSync(root+'/'+name)))
    assert.equal(bytes.includes(Buffer.from('OPENTRADING_SYNC_SECRET_SCRIPT')),false);assert.equal(bytes.includes(Buffer.from(code)),false)
    await run(right,async()=>{
      fixture.click('syncDisconnect');await fixture.wait(()=>!fixture.sync.personalSyncConnection.value)
      if(!(await fixture.chartApi.documents('scripts')).some(doc=>doc.id==='cross-device'))throw Error('Disconnect lost local data')
    })
    await run(left,async()=>{
      fixture.click('syncDeleteSpace');await fixture.wait(()=>document.querySelector('.confirm-dialog'))
      document.querySelector('.confirm-dialog footer button:last-child').click();await fixture.wait(()=>!fixture.sync.personalSyncConnection.value)
      if(!(await fixture.chartApi.documents('layouts')).some(doc=>doc.id==='layout'))throw Error('Delete lost local data')
    })
    const deleted=await run(right,async code=>{
      await fixture.sync.connectPersonalSync(code).catch(()=>{})
      return {connected:!!fixture.sync.personalSyncConnection.value,local:(await fixture.chartApi.documents('scripts')).some(doc=>doc.id==='cross-device')}
    },code)
    assert.deepEqual(deleted,{connected:false,local:true})
  }finally{await close(left);await close(right)}
})

test('idle sync avoids reading and hashing unchanged documents and still notices new writes',options,async()=>{
  const context=await session.context(),view=await page(context),other=await page(context)
  try{
    const result=await run(view,async()=>{
      const {chartApi,sync,wait}=fixture
      for(let i=0;i<12;i++)await chartApi.save('scripts','idle-'+i,{name:'Study '+i,data:{source:'// idle probe '+i+'x'.repeat(4096)},expected_version:0})
      await sync.connectPersonalSync();await wait(()=>!sync.personalSyncBusy.value);sync.stopPersonalSync()
      const revision=sync.personalSyncConnection.value.revision
      const stats={scans:0,reads:0,hashes:0}
      const store=IDBObjectStore.prototype,all=store.getAll,get=store.get,digest=crypto.subtle.digest
      store.getAll=function(...args){if(this.name==='documents')stats.scans++;return all.apply(this,args)}
      store.get=function(...args){if(this.name==='documents')stats.reads++;return get.apply(this,args)}
      crypto.subtle.digest=function(algorithm,data){
        if(new TextDecoder().decode(data).includes('// idle probe'))stats.hashes++
        return digest.call(this,algorithm,data)
      }
      try{await sync.syncPersonalData()}finally{store.getAll=all;store.get=get;crypto.subtle.digest=digest}
      if(sync.personalSyncError.value||sync.personalSyncConnection.value.revision!==revision)throw Error('Unexpected idle commit')
      return stats
    })
    assert.deepEqual(result,{scans:0,reads:0,hashes:0})
    await run(other,async()=>{
      await fixture.chartApi.save('scripts','idle-1',{name:'Edited',data:{source:'// edited'},expected_version:1})
    })
    await run(view,async()=>{
      const {sync}=fixture,revision=sync.personalSyncConnection.value.revision
      await sync.syncPersonalData()
      if(sync.personalSyncError.value||sync.personalSyncConnection.value.revision<=revision)throw Error('Cross-tab edit not synchronized')
    })
  }finally{await close(view);await close(other)}
})

test('interrupted conflict commit restores the unseen copy after a full reload',options,async()=>{
  const context=await session.context(),right=await page()
  let left=await page(context)
  try{
    const code=await run(left,async()=>{
      await fixture.chartApi.save('scripts','shared',{name:'Shared',data:{source:'old'},expected_version:0})
      await fixture.sync.connectPersonalSync();await fixture.wait(()=>!fixture.sync.personalSyncBusy.value)
      fixture.sync.stopPersonalSync();return fixture.sync.personalSyncCode()
    })
    await run(right,async code=>{
      await fixture.sync.connectPersonalSync(code);await fixture.wait(()=>!fixture.sync.personalSyncBusy.value)
      fixture.sync.stopPersonalSync()
      const doc=await fixture.chartApi.document('scripts','shared')
      await fixture.chartApi.save('scripts','shared',{name:'New',data:{source:'edit while offline'},expected_version:doc.version})
      await fixture.sync.syncPersonalData()
    },code)
    await run(left,async()=>{
      const doc=await fixture.chartApi.document('scripts','shared')
      await fixture.chartApi.remove('scripts','shared',doc.version)
      const native=window.fetch
      let interrupted=false
      window.fetch=async(url,init={})=>{
        const result=await native(url,init)
        if(result.ok&&init.method==='PUT'&&/\/sync\/vaults\/[a-f0-9]{32}$/.test(String(url))){
          interrupted=true;fixture.sync.stopPersonalSync()
        }
        return result
      }
      await fixture.sync.syncPersonalData()
      if(!interrupted)throw Error('no conflict commit')
    })
    await close(left);left=await page(context)
    await run(left,async()=>{await fixture.sync.syncPersonalData()})
    await run(right,async()=>{await fixture.sync.syncPersonalData()})
    const docs=await contents(left)
    assert.equal(docs.length,1);assert.notEqual(docs[0].id,'shared')
    assert.equal(docs[0].source,'edit while offline');assert.deepEqual(await contents(right),docs)
  }finally{await close(left);await close(right)}
})

test('real concurrent writers preserve both edits, propagate deletion, and recover a lost commit response without duplicate copies',options,async()=>{
  const left=await page(),right=await page(),stale=await page()
  try{
    const code=await run(left,async()=>{
      await fixture.chartApi.save('scripts','shared',{name:'Shared',data:{source:'original'},expected_version:0})
      await fixture.sync.connectPersonalSync();if(fixture.sync.personalSyncError.value)throw Error(fixture.sync.personalSyncError.value)
      await fixture.wait(()=>!fixture.sync.personalSyncBusy.value);fixture.sync.stopPersonalSync();return await fixture.sync.personalSyncCode()
    })
    await run(right,async code=>{
      await fixture.sync.connectPersonalSync(code);await fixture.wait(()=>!fixture.sync.personalSyncBusy.value);fixture.sync.stopPersonalSync()
    },code)
    await Promise.all([run(left,async()=>{
      const doc=await fixture.chartApi.document('scripts','shared')
      await fixture.chartApi.save('scripts','shared',{name:doc.name,data:{source:'left edit'},expected_version:doc.version})
    }),run(right,async()=>{
      const doc=await fixture.chartApi.document('scripts','shared')
      await fixture.chartApi.save('scripts','shared',{name:doc.name,data:{source:'right edit'},expected_version:doc.version})
    })])
    await Promise.all([run(left,async()=>{await fixture.sync.syncPersonalData()}),run(right,async()=>{await fixture.sync.syncPersonalData()})])
    await run(left,async()=>{await fixture.sync.syncPersonalData()});await run(right,async()=>{await fixture.sync.syncPersonalData()})
    const merged=await contents(left);assert.deepEqual(await contents(right),merged)
    assert.deepEqual(merged.map(doc=>doc.source).sort(),['left edit','right edit'])
    await Promise.all([run(left,async()=>{
      const doc=await fixture.chartApi.document('scripts','shared');await fixture.chartApi.remove('scripts','shared',doc.version)
    }),run(right,async()=>{
      const doc=await fixture.chartApi.document('scripts','shared')
      await fixture.chartApi.save('scripts','shared',{name:doc.name,data:{source:'edit during deletion'},expected_version:doc.version})
    })])
    await Promise.all([run(left,async()=>{await fixture.sync.syncPersonalData()}),run(right,async()=>{await fixture.sync.syncPersonalData()})])
    await run(left,async()=>{await fixture.sync.syncPersonalData()});await run(right,async()=>{await fixture.sync.syncPersonalData()})
    const afterDelete=await contents(left);assert.equal(afterDelete.some(doc=>doc.id==='shared'),false)
    assert.ok(afterDelete.some(doc=>doc.source==='edit during deletion'));assert.deepEqual(await contents(right),afterDelete)
    await run(stale,async code=>{
      await fixture.chartApi.save('scripts','shared',{name:'Offline old copy',data:{source:'original'},expected_version:0})
      await fixture.sync.connectPersonalSync(code);await fixture.wait(()=>!fixture.sync.personalSyncBusy.value);fixture.sync.stopPersonalSync()
    },code)
    const returning=await contents(stale);assert.equal(returning.some(doc=>doc.id==='shared'),false);assert.ok(returning.some(doc=>doc.source==='original'))
    await run(left,async()=>{
      await fixture.chartApi.save('scripts','lost-response',{name:'Lost response',data:{source:'exactly one copy'},expected_version:0})
      const native=window.fetch;let failed=false
      window.fetch=async(url,init={})=>{
        const result=await native(url,init)
        if(!failed&&init.method==='PUT'&&/\/sync\/vaults\/[a-f0-9]{32}$/.test(String(url))){failed=true;throw Error('Failed to fetch')}
        return result
      }
      await fixture.sync.syncPersonalData();if(!failed||fixture.sync.personalSyncError.value)throw Error('Commit response did not recover')
      window.fetch=native;await fixture.sync.syncPersonalData()
    })
    await run(right,async()=>{await fixture.sync.syncPersonalData()})
    const recovered=await contents(right);assert.equal(recovered.filter(doc=>doc.source==='exactly one copy').length,1)
    await run(left,async()=>{
      Object.defineProperty(navigator,'onLine',{configurable:true,value:false})
      await fixture.chartApi.save('scripts','offline',{name:'Offline',data:{source:'saved offline'},expected_version:0})
      await fixture.sync.syncPersonalData();if(!fixture.sync.personalSyncError.value)throw Error('Offline state was hidden')
      Object.defineProperty(navigator,'onLine',{configurable:true,value:true});await fixture.sync.syncPersonalData()
    })
    await run(right,async()=>{await fixture.sync.syncPersonalData()})
    assert.ok((await contents(right)).some(doc=>doc.id==='offline'&&doc.source==='saved offline'))
  }finally{await close(left);await close(right);await close(stale)}
})

test('an open workspace refreshes synced documents while preserving an unsaved Pine draft and an edited layout',options,async()=>{
  const left=await page(),right=await page()
  try{
    await run(left,async()=>{
      await fixture.chartApi.save('scripts','live-script',{name:'Live script',data:{source:'//@version=6\nindicator("Saved")\nplot(close)'},expected_version:0})
      fixture.app.unmount()
    })
    assert.deepEqual(await mountWorkspace(left,{persistDocuments:true}),[])
    const code=await run(left,async()=>{
      fixture.app=window.app;setup.documents.scriptId.value='live-script';await setup.documents.openScript();await setup.layoutsController.saveNow(true)
      await fixture.sync.connectPersonalSync();await fixture.wait(()=>!fixture.sync.personalSyncBusy.value)
      if(fixture.sync.personalSyncError.value)throw Error(fixture.sync.personalSyncError.value)
      fixture.sync.stopPersonalSync();return await fixture.sync.personalSyncCode()
    })
    await run(right,async code=>{
      await fixture.sync.connectPersonalSync(code);await fixture.wait(()=>!fixture.sync.personalSyncBusy.value)
      fixture.sync.stopPersonalSync();fixture.app.unmount()
    },code)
    assert.deepEqual(await mountWorkspace(right,{persistDocuments:true}),[])
    await run(right,async()=>{
      fixture.app=window.app
      setup.documents.scriptId.value='live-script';await setup.documents.openScript()
      setup.documents.source.value='//@version=6\nindicator("Unsaved local")\nplot(high)'
    })
    await run(left,async()=>{
      const doc=await fixture.chartApi.document('scripts','live-script')
      await fixture.chartApi.save('scripts','live-script',{name:doc.name,data:{source:'//@version=6\nindicator("Remote edit")\nplot(low)'},expected_version:doc.version})
      await fixture.sync.syncPersonalData()
    })
    const draft=await run(right,async()=>{
      await fixture.sync.syncPersonalData();await fixture.wait(()=>setup.documents.scriptConflict.value)
      return {draft:setup.documents.source.value,saved:setup.documents.selectedScript.value.data.source,dirty:setup.documents.scriptDirty.value}
    })
    assert.ok(draft.draft.includes('Unsaved local'));assert.ok(draft.saved.includes('Remote edit'));assert.equal(draft.dirty,true)
    await run(left,async()=>{
      const doc=await fixture.chartApi.document('scripts','live-script');await fixture.chartApi.remove('scripts','live-script',doc.version)
      await fixture.sync.syncPersonalData()
    })
    const deletedDraft=await run(right,async()=>{
      await fixture.sync.syncPersonalData();await fixture.wait(()=>setup.documents.scriptId.value==='')
      return {source:setup.documents.source.value,dirty:setup.documents.scriptDirty.value}
    })
    assert.ok(deletedDraft.source.includes('Unsaved local'));assert.equal(deletedDraft.dirty,true)
    const originalLayout=await run(left,async()=>setup.layoutsController.layoutId.value)
    await run(left,async id=>{
      const doc=await fixture.chartApi.document('layouts',id);await fixture.chartApi.remove('layouts',id,doc.version)
      await fixture.sync.syncPersonalData()
    },originalLayout)
    const layout=await run(right,async original=>{
      await setup.chart.setPeriod('15');setup.layoutsController.dirty()
      await fixture.sync.syncPersonalData()
      await fixture.wait(()=>setup.layoutsController.layoutId.value!==original)
      const id=setup.layoutsController.layoutId.value,saved=await fixture.chartApi.document('layouts',id)
      return {id,name:saved.name,timeframe:workspace.active.timeframe,errors}
    },originalLayout)
    assert.notEqual(layout.id,originalLayout);assert.ok(layout.name.includes('同步冲突副本'));assert.equal(layout.timeframe,'15');assert.deepEqual(layout.errors,[])
  }finally{await close(left);await close(right)}
})

test('a throttled multi-chunk upload resumes from persisted progress and releases its temporary encrypted cache',options,async()=>{
  const left=await page(),right=await page()
  try{
    const code=await run(left,async()=>{
      await fixture.sync.connectPersonalSync();await fixture.wait(()=>!fixture.sync.personalSyncBusy.value)
      fixture.sync.stopPersonalSync();return await fixture.sync.personalSyncCode()
    })
    const source=randomBytes(800000).toString('base64')
    const interrupted=await run(left,async source=>{
      await fixture.chartApi.save('scripts','large-source',{name:'Resume source',data:{source},expected_version:0})
      const native=window.fetch;let first='',blocked=true;const sent=[]
      window.fetch=async(url,init={})=>{
        if(init.method==='PUT'&&String(url).includes('/blobs/')){
          if(!first)first=String(url)
          if(blocked&&String(url)!==first)return new Response(JSON.stringify({detail:'Test request limit'}),{status:503})
          sent.push(String(url))
        }
        return native(url,init)
      }
      await fixture.sync.syncPersonalData()
      if(!fixture.sync.personalSyncError.value)throw Error('The interrupted upload was not retained')
      const db=await import('/src/modules/personal/browserDatabase.ts')
      const progress=await db.personalTransaction(['personal-sync-chunks'],'readonly',tx=>db.idbValue(tx.objectStore('personal-sync-chunks').getAll()))
      window.resumeFixture={sent,first,unblock:()=>{blocked=false},native}
      return {chunks:progress.length,uploaded:progress.filter(chunk=>chunk.uploadedAt>0).length,firstCount:sent.filter(path=>path===first).length}
    },source)
    assert.ok(interrupted.chunks>3);assert.equal(interrupted.uploaded,1);assert.equal(interrupted.firstCount,1)
    const resumed=await run(left,async()=>{
      resumeFixture.unblock();await fixture.sync.syncPersonalData()
      if(fixture.sync.personalSyncError.value)throw Error(fixture.sync.personalSyncError.value)
      const db=await import('/src/modules/personal/browserDatabase.ts')
      const counts=await db.personalTransaction(['personal-sync-chunks','personal-sync-objects'],'readonly',async tx=>({
        chunks:await db.idbValue(tx.objectStore('personal-sync-chunks').count()),objects:await db.idbValue(tx.objectStore('personal-sync-objects').count())}))
      window.fetch=resumeFixture.native
      return {...counts,firstCount:resumeFixture.sent.filter(path=>path===resumeFixture.first).length}
    })
    assert.deepEqual(resumed,{chunks:0,objects:0,firstCount:1})
    const received=await run(right,async code=>{
      await fixture.sync.connectPersonalSync(code);await fixture.wait(()=>!fixture.sync.personalSyncBusy.value)
      return (await fixture.chartApi.document('scripts','large-source')).data.source
    },code)
    assert.equal(received,source)
  }finally{await close(left);await close(right)}
})

test('conflicting preferences can be restored and an in-flight upload can be disconnected without publishing partial data',options,async()=>{
  const left=await page(),right=await page(),backupPage=await page()
  try{
    const code=await run(left,async()=>{
      localStorage.setItem('opentrading.chart.periods',JSON.stringify({version:1,custom:[],favorites:['1h']}))
      await fixture.sync.connectPersonalSync();await fixture.wait(()=>!fixture.sync.personalSyncBusy.value)
      fixture.sync.stopPersonalSync();return await fixture.sync.personalSyncCode()
    })
    await run(right,async code=>{
      await fixture.sync.connectPersonalSync(code);await fixture.wait(()=>!fixture.sync.personalSyncBusy.value);fixture.sync.stopPersonalSync()
    },code)
    await run(left,async()=>{
      localStorage.setItem('opentrading.chart.periods',JSON.stringify({version:1,custom:['7m'],favorites:['7m']}));await fixture.sync.syncPersonalData()
    })
    const conflict=await run(right,async()=>{
      localStorage.setItem('opentrading.chart.periods',JSON.stringify({version:1,custom:['9m'],favorites:['9m']}));await fixture.sync.syncPersonalData()
      await fixture.wait(()=>[...document.querySelectorAll('button')].some(node=>node.textContent.trim()===fixture.cw('syncRestorePreference')))
      const selected=JSON.parse(localStorage.getItem('opentrading.chart.periods'))
      const backup=await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).exportBrowserData()
      if(JSON.stringify(backup).includes(fixture.sync.personalSyncConnection.value.secret))throw Error('Backup exposed sync credentials')
      fixture.click('syncRestorePreference')
      await fixture.wait(()=>!fixture.sync.personalSyncBusy.value&&![...document.querySelectorAll('button')].some(node=>node.textContent.trim()===fixture.cw('syncRestorePreference')))
      return {selected,restored:JSON.parse(localStorage.getItem('opentrading.chart.periods')),backup:JSON.stringify(backup)}
    })
    assert.deepEqual(conflict.selected.favorites,['7m']);assert.deepEqual(conflict.restored.favorites,['9m'])
    const restoredBackup=await run(backupPage,async backup=>{
      await (await import('/src/modules/chartWorkspace/browserDataBackup.ts')).importBrowserData(backup)
      const data=await import('/src/modules/personal/personalSyncData.ts'),copies=await data.syncPreferenceConflicts()
      return {count:copies.length,value:JSON.parse(copies[0].value),connected:!!await data.readSyncConfiguration()}
    },conflict.backup)
    assert.equal(restoredBackup.count,1);assert.deepEqual(restoredBackup.value.favorites,['9m']);assert.equal(restoredBackup.connected,false)
    const cancelled=await run(right,async()=>{
      await fixture.chartApi.save('scripts','cancelled-source',{name:'Cancelled upload',data:{source:'local data survives'},expected_version:0})
      const native=window.fetch;let blocked=false
      window.fetch=(url,init={})=>{
        if(init.method==='PUT'&&String(url).includes('/blobs/')){blocked=true;return new Promise((resolve,reject)=>{init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true})})}
        return native(url,init)
      }
      const pending=fixture.sync.syncPersonalData();await fixture.wait(()=>blocked&&fixture.sync.personalSyncBusy.value)
      const stop=[...document.querySelectorAll('button')].find(node=>node.textContent.trim()===fixture.cw('syncDisconnect'))
      if(stop.disabled)throw Error('Disconnect must remain available while uploading')
      stop.click();await fixture.wait(()=>!fixture.sync.personalSyncConnection.value&&!fixture.sync.personalSyncBusy.value);await pending
      window.fetch=native
      const db=await import('/src/modules/personal/browserDatabase.ts')
      return {source:(await fixture.chartApi.document('scripts','cancelled-source')).data.source,
        cached:await db.personalTransaction(['personal-sync-chunks'],'readonly',tx=>db.idbValue(tx.objectStore('personal-sync-chunks').count()))}
    })
    assert.deepEqual(cancelled,{source:'local data survives',cached:0})
    const published=await run(left,async()=>{
      await fixture.sync.syncPersonalData()
      return (await fixture.chartApi.documents('scripts')).some(doc=>doc.id==='cancelled-source')
    })
    assert.equal(published,false)
  }finally{await close(left);await close(right);await close(backupPage)}
})

test('an idle tab starts sync after another tab opts in and a stale disconnect cannot remove a newer connection',options,async()=>{
  const context=await session.context(),left=await page(context),right=await session.page(context)
  let leftClosed=false
  try{
    assert.equal(await run(right,async()=>{
      const data=await import('/src/modules/personal/personalSyncData.ts')
      window.stopSyncWatch=data.watchPersonalSyncConnection(async()=>{
        window.idleSync=await import('/src/modules/personal/personalSync.ts');idleSync.startPersonalSync()
      })
      window.idleWait=async check=>{const until=performance.now()+8000;while(!check()){if(performance.now()>until)throw Error('Idle tab did not sync');await new Promise(resolve=>setTimeout(resolve,10))}}
      await data.readSyncConfiguration();return !!window.idleSync
    }),false)
    await run(left,async()=>{await fixture.sync.connectPersonalSync();await fixture.wait(()=>!fixture.sync.personalSyncBusy.value)})
    await run(right,async()=>{await idleWait(()=>window.idleSync?.personalSyncConnection.value?.lastAt&&!idleSync.personalSyncBusy.value)})
    await close(left);leftClosed=true
    const result=await run(right,async()=>{
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts'),data=await import('/src/modules/personal/personalSyncData.ts')
      const initial=idleSync.personalSyncConnection.value.revision
      await chartApi.save('scripts','other-tab',{name:'Other tab',data:{source:'continues after creator closes'},expected_version:0})
      await idleWait(()=>idleSync.personalSyncConnection.value.revision>initial&&!idleSync.personalSyncBusy.value)
      const previous=await data.readSyncConfiguration()
      await idleSync.disconnectPersonalSync();await idleSync.connectPersonalSync()
      const current=await data.readSyncConfiguration()
      await idleSync.disconnectPersonalSync(previous)
      const after=await data.readSyncConfiguration()
      return {uploaded:initial<previous.revision,kept:after?.vault===current.vault&&after?.session===current.session,
        source:(await chartApi.document('scripts','other-tab')).data.source}
    })
    assert.deepEqual(result,{uploaded:true,kept:true,source:'continues after creator closes'})
  }finally{
    if(!leftClosed)await close(left)
    await run(right,async()=>{window.idleSync?.stopPersonalSync();window.stopSyncWatch?.()}).catch(()=>{})
    await right.close()
  }
})
