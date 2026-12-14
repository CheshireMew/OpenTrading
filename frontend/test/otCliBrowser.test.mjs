import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

const root = fileURLToPath(new URL('../../',import.meta.url))
const local = path.join(root,'venv', process.platform==='win32'?'Scripts/python.exe':'bin/python')
const python = process.env.OPENTRADING_PYTHON || (existsSync(local)?local:'python')
function start(args,token='') {
  return spawn(python,['-B','-m','scripts.ot',...args],{cwd:root,windowsHide:true,
    env:{...process.env,PYTHONUTF8:'1',OT_BRIDGE_TOKEN:token},stdio:['pipe','pipe','inherit']})
}
const options = { timeout: 150000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }

test('ot only edits the opted-in page through public chart APIs and local document stores',options, async()=>{
  const browser = await browserSession()
  const bridge=start(['system','bridge','--origin',browser.origin])
  const lines=createInterface({input:bridge.stdout})
  try {
    const {data}=JSON.parse((await once(lines,'line'))[0])
    const context=await browser.context()
    const page=await browser.page(context)
    async function call(key,input={},error=null,token=data.token) {
      const task=start([...key.split('.'),'--json','-'],token)
      let out=''
      task.stdout.on('data',b=>out+=b)
      task.stdin.end(JSON.stringify(input))
      const [exit]=await once(task,'close')
      const result=JSON.parse(out)
      assert.equal(result.error?.code??null,error,key+' '+JSON.stringify(result.error))
      assert.equal(exit,error?1:0)
      return result.data
    }
    assert.equal((await call('system.status')).connected,false)
    await call('chart.read',{},'disconnected')
    assert.deepEqual(await mountWorkspace(page,{persistDocuments:true}),[])
    const policy=readFileSync(path.join(root,'deployment/page-headers.conf'),'utf8').match(/connect-src [^;]+/)[0]
    await page.evaluate(`
      const meta=document.createElement('meta')
      meta.httpEquiv='Content-Security-Policy'
      meta.content=input.policy+'; upgrade-insecure-requests'
      document.head.appendChild(meta)
      location.hash=input.hash
    `,{hash:new URL(data.url).hash,policy})
    await page.evaluate(`
      await waitFor(()=>document.querySelector('.confirm-dialog'))
      document.querySelector('.confirm-dialog .app-button-primary').click()
      await waitFor(()=>setup.otConnected)
      await settle()
    `)
    assert.equal((await call('system.status')).connected,true)
    await call('chart.read',{},'forbidden','invalid')
    const original=await call('chart.read')
    const rows=await call('chart.data',{limit:5})
    assert.equal(rows.bars.length,5)
    assert.equal(rows.bars[0].closed,true)
    const time=rows.bars[0].time
    const draw={tool:'hline',anchors:[{time,price:103}],revision:original.revision}
    assert.equal((await call('chart.draw',{...draw,dry_run:true})).dryRun,true)
    assert.equal((await call('chart.read')).cells[0].drawings.length,0)
    const added=await call('chart.draw',draw)
    assert.equal(added.cells[0].drawings[0].anchors[0].price,103)
    await call('chart.draw',draw,'conflict')
    const undone=await call('chart.undo',{revision:added.revision})
    assert.equal(undone.cells[0].drawings.length,0)
    const redone=await call('chart.redo',{revision:undone.revision})
    assert.equal(redone.cells[0].drawings.length,1)
    const edit=await call('chart.update',{...draw,revision:redone.revision,id:added.changes.id,anchors:[{time,price:104}]})
    assert.equal(edit.changes.anchors[0].price,104)
    const mark=await call('chart.draw',{revision:edit.revision,tool:'text',text:'Event',anchors:[{time,price:99}]})
    assert.equal(mark.changes.text.value,'Event')
    const indicator=await call('indicator.add',{revision:mark.revision,kind:'ema',inputs:{length:8}})
    const series=await call('chart.data',{limit:5})
    assert.ok(series.indicators.some(s=>s.points.some(p=>Number.isFinite(p.value))))
    const changed=await call('indicator.update',{revision:indicator.revision,id:indicator.changes.id,inputs:{length:12}})
    assert.equal(changed.changes.inputs.length,12)
    const prior=await call('chart.undo',{revision:changed.revision})
    assert.equal(prior.cells[0].indicators.find(i=>i.kind==='ema').inputs.length,8)
    const again=await call('chart.redo',{revision:prior.revision})
    assert.equal(again.cells[0].indicators.find(i=>i.kind==='ema').inputs.length,12)
    const where=await call('chart.goto',{revision:again.revision,at:time})
    assert.ok(where.changes.range.from<=time && where.changes.range.to>=time)
    let revision=where.revision
    for(const tool of ['trendline','rectangle','triangle']) {
      const anchors=rows.bars.slice(0,tool==='triangle'?3:2).map((bar,i)=>({time:bar.time,price:[100,102,101][i]}))
      const shape=await call('chart.draw',{revision,tool,anchors})
      assert.equal(shape.changes.anchors.length,anchors.length)
      revision=(await call('chart.remove',{revision:shape.revision,id:shape.changes.id})).revision
    }
    const script=await call('pine.save',{name:'Local test',source:'//@version=6\nindicator("Local test")\nplot(close)\nalertcondition(close>0,"Positive","Positive")'})
    assert.match((await call('pine.read',{id:script.id})).data.source,/plot/)
    const plotted=await call('indicator.add',{revision,kind:'pine:'+script.id})
    assert.ok(plotted.cells[0].indicators.some(i=>i.kind==='pine'))
    await call('indicator.remove',{revision:plotted.revision,id:plotted.changes.id})
    const list=await call('watchlist.put',{name:'Candidates',symbols:['BTCUSDT','ETHUSDT']})
    assert.equal((await call('watchlist.list')).selected,list.id)
    const revised=await call('watchlist.put',{name:'Candidates',id:list.id,version:list.version,mode:'remove',symbols:['BTCUSDT']})
    assert.deepEqual(revised.data.symbols,['binance:spot:ETHUSDT'])
    await call('watchlist.put',{name:'Bad',id:list.id,version:list.version,symbols:['ETHUSDT']},'conflict')
    await call('watchlist.restore',{id:list.id,version:revised.version,previous:list.version})
    const rules=[{name:'Price',symbols:['BTCUSDT'],price:110},{name:'Breakout',watchlist:list.id,high_days:20},
      {name:'Script',symbols:['BTCUSDT'],script_id:script.id,tf:'1h'}]
    assert.equal((await call('alert.check',{rules})).items.length,3)
    assert.equal((await call('alert.list')).items.length,0)
    const alerts=await call('alert.create',{rules})
    assert.equal(alerts.items[1].symbols.length,2)
    const targets=alerts.items.map(({id,version})=>({id,version}))
    const paused=await call('alert.pause',{targets})
    assert.ok(paused.items.every(a=>!a.enabled))
    const resumed=await call('alert.resume',{targets:paused.items.map(({id,version})=>({id,version}))})
    assert.ok(resumed.items.every(a=>a.enabled))
    const {id,version}=resumed.items[0]
    const updated=await call('alert.update',{id,version,rule:{...rules[0],price:115}})
    assert.equal(updated.items[0].threshold,115)
    const before=await call('chart.read')
    const cells=['5m','1h','4h','1d'].map(tf=>({symbol:'ETHUSDT',tf}))
    const layout=await call('chart.layout',{revision:before.revision,name:'Four',cells})
    assert.deepEqual(layout.cells.map(c=>c.tf),cells.map(c=>c.tf))
    assert.notEqual(layout.layout.id,before.layout.id)
    const restored=await call('chart.switch',{revision:layout.revision,id:before.layout.id})
    assert.equal(restored.cells.length,1)
    assert.equal(restored.cells[0].drawings.length,2)
    assert.deepEqual(await page.evaluate('return errors'),[])
    const other=await browser.page(await browser.context())
    assert.deepEqual(await mountWorkspace(other,{persistDocuments:true}),[])
    assert.equal(await other.evaluate('return setup.watchlists.some(l=>l.name==="Candidates") || setup.scripts.some(s=>s.name==="Local test") || setup.otConnected'),false)
    await other.close()
    await page.close()
    await call('chart.read',{},'disconnected')
    const reopen=await browser.page(context)
    await mountWorkspace(reopen,{persistDocuments:true})
    assert.equal(await reopen.evaluate('return setup.scripts.some(s=>s.name==="Local test") && setup.watchlists.some(l=>l.name==="Candidates") && workspace.active.chart.drawings.all().length===2'),true)
    await reopen.close()
  } finally {
    lines.close()
    bridge.kill()
    await browser.close()
  }
})
