import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'

let session
after(async()=>{await session?.close()})
const options={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER||process.env.OPENTRADING_TEST_COLLECT==='1'}
async function pageAt(){session??=await browserSession();const page=await session.page(await session.context());assert.deepEqual(await mountWorkspace(page),[]);return page}
async function installSource(page){
  await page.evaluate(`
    const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
    window.tradeQueries=[];window.partialTrades=false;window.holdTrades=false;window.pendingTrades=[];
    chartApi.footprints=async(query,signal)=>{
      const record={query,signal};tradeQueries.push(record);
      if(holdTrades)await new Promise(resolve=>pendingTrades.push(resolve));
      const info=catalog.find(item=>item.id===query.symbol),step=info.metadata.mintick*query.ticks_per_row;
      return {symbol:info,observed_at:Date.now(),footprints:query.windows.map((window,index)=>({key:window.key,time:window.time,closeTime:window.closeTime,rowSize:step,
        rows:[{price:100,buyVolume:2,sellVolume:0,tradeCount:1},{price:102,buyVolume:0,sellVolume:1,tradeCount:1}],
        firstTradeId:String(index*2+1),lastTradeId:String(index*2+2),tradeCount:2,buyVolume:2,sellVolume:1,minDelta:-1,maxDelta:2,complete:!partialTrades}))};
    };
  `)
}

test('VRVP renders actual price and aggressor rows, persists parameters and refuses partial coverage',options,async()=>{
  const page=await pageAt()
  try{
    await installSource(page)
    const scenario=async()=>{
      const {getNativeIndicator}=await import('/test/helpers/nativeIndicatorsPage.ts')
      const {captureTemplateStudies}=await import('/src/modules/chartWorkspace/indicatorTemplates.ts')
      const {volumeProfileRuntime}=await import('/src/modules/chartWorkspace/volumeProfile.ts')
      const descriptor=getNativeIndicator('vpvr'),create=descriptor.create
      window.profileProbe={}
      descriptor.create=()=>{
        const instance=create(),start=instance.start.bind(instance),wrapped=new WeakSet()
        instance.start=(ctx,inputs)=>start(new Proxy(ctx,{get(target,key){
          if(key==='pushData')return data=>{
            if(data?.profileFor){
              profileProbe.source=data
              if(!wrapped.has(data)){wrapped.add(data);const read=data.profileFor;data.profileFor=bars=>{const result=read(bars);profileProbe.result=result;return result}}
            }
            return target.pushData(data)
          }
          const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value
        }}),inputs)
        return instance
      }
      const chart=workspace.active.chart
      const runtime=volumeProfileRuntime(chart.data);runtime.paused=false;for(const action of runtime.actions)action()
      const handle=chart.addNativeIndicator('vpvr',{inputs:{profileSource:'trades',rows:160,maxTrades:10000}})
      try{await waitFor(()=>profileProbe.result?.total>0);await settle()}catch(error){throw Error(String(error)+JSON.stringify({queries:tradeQueries.length,source:!!profileProbe.source,state:profileProbe.source?.tradeState(),inputs:handle.inputValues(),errors}))}
      const profile=profileProbe.result,requested=tradeQueries.reduce((sum,item)=>sum+item.query.windows.length,0)
      const actual={total:profile.total,up:profile.rows.reduce((sum,row)=>sum+row.up,0),down:profile.rows.reduce((sum,row)=>sum+row.down,0),empty:profile.rows.some(row=>row.price>100.1&&row.price<101.9&&row.up+row.down===0),requests:requested}
      chart.renderer.openIndicatorSettings(handle.id);await settle()
      const localized=document.querySelector('.vela-ind-dialog').textContent.includes('成交量来源')
      document.querySelectorAll('.vela-ind-dialog .vela-dialog-footer button')[2].click();await settle()
      const template=captureTemplateStudies(workspace.active).find(item=>item.nativeType==='vpvr')
      partialTrades=true;handle.setInputs({maxTrades:1});await waitFor(()=>profileProbe.source?.tradeState()==='partial');await settle()
      const partial={state:profileProbe.source.tradeState(),profile:!!profileProbe.result}
      partialTrades=false;handle.setInputs({maxTrades:10001});await waitFor(()=>profileProbe.result?.total>0)
      holdTrades=true;handle.setInputs({maxTrades:10002});await waitFor(()=>pendingTrades.length>0)
      const request=tradeQueries.at(-1);handle.setVisible(false);await settle()
      const cancelled=request.signal.aborted;for(const done of pendingTrades)done();await settle()
      const result={actual,localized,inputs:template.inputs,partial,cancelled,errors:[...errors]}
      app.unmount();return result
    }
    const result=await page.evaluate('return ('+scenario.toString()+')()')
    assert.equal(result.actual.total,result.actual.requests*3);assert.equal(result.actual.up,result.actual.requests*2);assert.equal(result.actual.down,result.actual.requests)
    assert.equal(result.actual.empty,true);assert.equal(result.localized,true)
    assert.equal(result.inputs.profileSource,'trades');assert.equal(result.inputs.maxTrades,10000)
    assert.deepEqual(result.partial,{state:'partial',profile:false});assert.equal(result.cancelled,true);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('fixed-range actual profiles keep developing POC and value area, settings and source when cloned or restored',options,async()=>{
  const page=await pageAt()
  try{
    await installSource(page)
    const scenario=async()=>{
      const {deserializeDrawing,getDrawingType}=await import('/test/helpers/nativeIndicatorsPage.ts')
      const {volumeProfileRuntime}=await import('/src/modules/chartWorkspace/volumeProfile.ts')
      const chart=workspace.active.chart,bars=renderer().sourceBars
      const runtime=volumeProfileRuntime(chart.data);runtime.paused=false;for(const action of runtime.actions)action()
      window.fixedProbe={}
      const definition=getDrawingType('fixedrangevp'),create=definition.create
      definition.create=init=>{const item=create(init),compute=item.compute.bind(item);item.compute=proj=>{const result=compute(proj);fixedProbe.result=result;fixedProbe.projector=proj;fixedProbe.drawing=item;return result};return item}
      const drawing=chart.drawings.add('fixedrangevp',{anchors:[{time:bars[bars.length-5].time,price:99},{time:bars[bars.length-2].time,price:102}]})
      const original=drawing.serialize()
      chart.drawings.update(drawing.id,{props:{...original.props,profileSource:'trades',maxTrades:10000,rows:64,showDevelopingPoc:true,showDevelopingVa:true}})
      chart.drawings.select([drawing.id]);await settle()
      try{await waitFor(()=>fixedProbe.result?.profile.total>0);await settle()}catch(error){throw Error(String(error)+JSON.stringify({queries:tradeQueries.length,source:drawing.frvp.profileSource,state:fixedProbe.projector?.fixedProfiles?.state(drawing.id),errors}))}
      const result=fixedProbe.result,doc=fixedProbe.drawing.serialize(),restored=deserializeDrawing(doc)
      const actual={total:result.profile.total,up:result.profile.rows.reduce((sum,row)=>sum+row.up,0),down:result.profile.rows.reduce((sum,row)=>sum+row.down,0),poc:result.profile.rows[result.profile.poc].price,developing:result.developingPoc.length,va:result.developingVaHigh.length}
      const saved={source:restored.frvp.profileSource,maxTrades:restored.frvp.maxTrades,rows:restored.frvp.rows}
      partialTrades=true;chart.drawings.update(drawing.id,{props:{...doc.props,maxTrades:1}})
      chart.drawings.select([drawing.id])
      await waitFor(()=>fixedProbe.projector.fixedProfiles.state(drawing.id)==='partial');await settle()
      const partial={hasProfile:!!fixedProbe.result,state:fixedProbe.projector.fixedProfiles.state(drawing.id)}
      const report={actual,saved,partial,requests:tradeQueries.map(item=>({count:item.query.windows.length,limit:item.query.max_ticks})),errors:[...errors]}
      app.unmount();return report
    }
    const result=await page.evaluate('return ('+scenario.toString()+')()')
    assert.ok(result.actual.total>0);assert.equal(result.actual.up,result.actual.down*2);assert.equal(result.actual.poc,100,JSON.stringify(result))
    assert.ok(result.actual.developing>=2);assert.equal(result.actual.va,result.actual.developing)
    assert.deepEqual(result.saved,{source:'trades',maxTrades:10000,rows:64})
    assert.deepEqual(result.partial,{hasProfile:false,state:'partial'});assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('profile source controls save the real source and trade limit, cancel changes and preserve undo and redo',options,async()=>{
  const page=await pageAt()
  try{
    const scenario=async()=>{
      const chart=workspace.active.chart,bars=renderer().sourceBars
      const drawing=chart.drawings.add('fixedrangevp',{anchors:[{time:bars[bars.length-5].time,price:99},{time:bars[bars.length-2].time,price:102}]})
      const read=()=>chart.drawings.all().find(item=>item.id===drawing.id).props
      const open=async()=>{chart.drawings.openSettings(drawing.id);document.querySelector('.vela-dpop button[data-tip="Settings"]').click();await settle()}
      const choose=async()=>{
        document.querySelector('[data-drawing-setting="frvp.profileSource"] button').click();await settle()
        const item=[...document.querySelectorAll('.vela-select-item')].find(option=>/真实主动成交|Trades \(aggressor\)/.test(option.textContent))
        if(!item)throw Error('Missing source option: '+[...document.querySelectorAll('.vela-select-item')].map(item=>item.textContent).join(','))
        item.click();await settle()
      }
      await open();const localized=document.querySelector('.cw-drawing-settings').textContent.includes('成交量来源')
      await choose();document.querySelector('.cw-drawing-cancel').click();await settle()
      const cancelled=read().profileSource
      await open();await choose()
      const limit=document.querySelector('[data-drawing-setting="frvp.maxTrades"] input');limit.focus();limit.value='12345';limit.blur()
      const rows=document.querySelector('[data-drawing-setting="frvp.rows"] input');rows.focus();rows.value='64';rows.blur()
      document.querySelector('.cw-drawing-confirm').click();await settle()
      const accepted={source:read().profileSource,limit:read().maxTrades,rows:read().rows}
      chart.drawings.undo();await settle();const undone=read().profileSource
      chart.drawings.redo();await settle();const redone={source:read().profileSource,limit:read().maxTrades,rows:read().rows}
      const result={localized,cancelled,accepted,undone,redone,errors:[...errors]};app.unmount();return result
    }
    const result=await page.evaluate('return ('+scenario.toString()+')()')
    assert.equal(result.localized,true);assert.equal(result.cancelled,'candles');assert.equal(result.undone,'candles')
    assert.deepEqual(result.accepted,{source:'trades',limit:12345,rows:64});assert.deepEqual(result.redone,result.accepted);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})
