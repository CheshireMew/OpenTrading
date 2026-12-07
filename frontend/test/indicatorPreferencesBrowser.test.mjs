import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

const inspect = `
  const {findScriptIndicators}=await import('/src/modules/chartWorkspace/persistence.ts');
  const clean=handle=>Object.fromEntries(Object.entries(handle?.inputValues()??{}).filter(([key])=>key!=='__opentrading_visibility'));
  return workspace.cells().map(cell=>{const pine=findScriptIndicators(cell.chart,input.scriptId)[0];return {
    symbol:cell.symbol,timeframe:cell.timeframe,
    ema:clean(cell.chart.indicators().find(h=>h.nativeType==='ema')),
    rsi:clean(cell.chart.indicators().find(h=>h.nativeType==='rsi')),
    pine:clean(pine),props:pine?.propValues(),
  }});
`

test('personal settings for native and Pine indicators survive other charts, old layouts, recreation and reopening, while Cancel stays local', {
  timeout: 75_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1',
}, async () => {
  const browser = await browserSession(), context = await browser.context(), identity = { scriptId: 'personal-' + randomUUID() }
  let page = await browser.page(context, { evaluateTimeout: 50_000 })
  try {
    assert.deepEqual(await mountWorkspace(page, { persistDocuments: true }), [])
    const result = await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const {findScriptIndicators}=await import('/src/modules/chartWorkspace/persistence.ts');
      const {INDICATOR_PREFERENCES_PREFIX}=await import('/src/modules/chartWorkspace/indicatorPreferences.ts');
      workspace.setLayout('2h');await Promise.all(workspace.cells().map(c=>c.chart.ready()));await settle();
      const [first,second]=workspace.cells();
      for(const cell of [first,second]){cell.chart.addNativeIndicator('ema');cell.chart.addNativeIndicator('rsi')}
      const source=['//@version=6','indicator("Personal Pine",overlay=true)','length=input.int(3,"Length")',
        'tone=input.color(color.aqua,"Tone")','plot(ta.ema(close,length),color=tone)'].join(String.fromCharCode(10));
      const script=await chartApi.save('scripts',input.scriptId,{name:'Personal Pine',data:{source,language:'pine'},expected_version:0});
      setup.documents.scripts.value=[script,...setup.documents.scripts.value];
      for(const cell of [first,second]){workspace.setActiveCell(cell.id);await setup.execution.addSavedScript(script)}
      await setup.chart.selectSymbol('binance:spot:ETHUSDT',second.id);await setup.chart.setPeriod('240',second.id);await settle();
      const old=JSON.parse(JSON.stringify(setup.chart.snapshot()));
      const ema=cell=>cell.chart.indicators().find(h=>h.nativeType==='ema');
      const rsi=cell=>cell.chart.indicators().find(h=>h.nativeType==='rsi');
      const pine=cell=>findScriptIndicators(cell.chart,script.id)[0];
      const open=async(cell,handle)=>{
        workspace.setActiveCell(cell.id);const end=performance.now()+6000;
        while(true){WorkspaceRenderer.forHost(cell.host).openIndicatorSettings(handle.id);await settle();if(document.querySelector('.vela-ind-dialog'))return;
          if(performance.now()>end)throw Error('Indicator settings unavailable: '+handle.title);await new Promise(resolve=>setTimeout(resolve,20))}
      };
      const footer=async index=>{document.querySelectorAll('.vela-ind-dialog .vela-dialog-footer button')[index].click();await settle()};
      const inputValue=(handle,key,value)=>{const field=document.getElementById('vela-inp-'+handle.id+'-'+key);if(!field)throw Error('Missing setting '+key);field.focus();field.value=String(value);field.dispatchEvent(new Event('input',{bubbles:true}));field.blur()};
      await open(first,ema(first));document.querySelector('.cw-ma-row [data-field=color]').click();document.querySelector('.cw-ma-row [data-color="#f5a623"]').click();
      document.querySelector('.cw-ma-add').click();await footer(2);
      const emaExpected=JSON.stringify(ema(first).inputValues());
      await waitFor(()=>JSON.stringify(ema(second).inputValues())===emaExpected);
      await open(first,rsi(first));inputValue(rsi(first),'length',9);rsi(first).setInput('color','#9b6dff');await footer(2);
      await waitFor(()=>rsi(second).inputValues().length===9&&rsi(second).inputValues().color==='#9b6dff').catch(error=>{throw Error(error.message+' '+JSON.stringify({first:rsi(first).inputValues(),second:rsi(second).inputValues(),saved:localStorage.getItem(INDICATOR_PREFERENCES_PREFIX+'native:rsi')}))});
      await open(first,pine(first));inputValue(pine(first),'length',8);pine(first).setInput('tone','#f5a623');pine(first).setProps({precision:4});await footer(2);
      await waitFor(()=>pine(second).inputValues().length===8&&pine(second).inputValues().tone==='#f5a623'&&pine(second).propValues().precision===4);
      const savedEma=localStorage.getItem(INDICATOR_PREFERENCES_PREFIX+'native:ema');
      await open(first,ema(first));document.querySelector('.cw-ma-add').click();await settle();
      const previewLocal=JSON.parse(ema(first).inputValues().additionalLines).length===2&&JSON.parse(ema(second).inputValues().additionalLines).length===1;
      await footer(1);
      const cancelled=ema(first).inputValues().color==='#f5a623'&&JSON.parse(ema(first).inputValues().additionalLines).length===1&&savedEma===localStorage.getItem(INDICATOR_PREFERENCES_PREFIX+'native:ema');
      await open(first,ema(first));await footer(0);
      const resetLocal=ema(first).inputValues().additionalLines==='[]'&&savedEma===localStorage.getItem(INDICATOR_PREFERENCES_PREFIX+'native:ema');
      await footer(1);
      const resetCancelled=ema(first).inputValues().color==='#f5a623'&&JSON.parse(ema(first).inputValues().additionalLines).length===1;
      workspace.setLayout('4');await settle();workspace.setLayout('1');await settle();workspace.applyState(old);await settle();
      await waitFor(()=>workspace.cells().every(cell=>ema(cell)?.inputValues().color==='#f5a623'&&rsi(cell)?.inputValues().length===9&&pine(cell)?.inputValues().length===8));
      const restored=workspace.cells().every(cell=>JSON.parse(ema(cell).inputValues().additionalLines).some(line=>line.length===60)&&pine(cell).propValues().precision===4);
      const target=workspace.cells()[1];workspace.setActiveCell(target.id);
      ema(target).remove();rsi(target).remove();pine(target).remove();
      workspace.context().addNativeIndicator('ema');workspace.context().addNativeIndicator('rsi');await setup.execution.addSavedScript(script);await settle();
      const recreated=ema(target).inputValues().color==='#f5a623'&&JSON.parse(ema(target).inputValues().additionalLines).some(line=>line.length===60)&&rsi(target).inputValues().length===9&&pine(target).inputValues().length===8;
      await setup.layoutsController.saveNow(true);
      return {previewLocal,cancelled,resetLocal,resetCancelled,restored,recreated,errors};
    `, identity)
    assert.deepEqual(result, { previewLocal: true, cancelled: true, resetLocal: true, resetCancelled: true, restored: true, recreated: true, errors: [] })
    const expected = await page.evaluate(inspect, identity)
    await page.close(); page = await browser.page(context)
    assert.deepEqual(await mountWorkspace(page, { persistDocuments: true }), [])
    await page.evaluate('await settle();')
    assert.deepEqual(await page.evaluate(inspect, identity), expected)
  } finally { await page.close(); await browser.close() }
})

test('old settings migrate from the active chart, repeated indicators keep their separate periods and source-only Pine shares exact source', {
  timeout: 45_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1',
}, async () => {
  const browser = await browserSession(), context = await browser.context(), page = await browser.page(context, { evaluateTimeout: 30_000 })
  try {
    await page.evaluate(`
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
      const chart=(id,color,additionalLines)=>({id,symbol:'opentrading:binance:spot:BTCUSDT',timeframe:'60',indicators:{manifest:[],natives:[{type:'ema',inputs:{color,additionalLines}}]}});
      await chartApi.save('layouts','legacy-active',{name:'Legacy',expected_version:0,data:{state:{version:1,layout:'2h',activeCellId:'c2',charts:[
        chart('c1','#3786ff','[]'),chart('c2','#f5a623',JSON.stringify([{id:'slow',length:60,color:'#9b6dff',width:2,offset:0,visible:true}]))]}}});
    `)
    await mountWorkspace(page, { persistDocuments: true })
    const result = await page.evaluate(`
      await settle();const [first,second]=workspace.cells();
      const migrated=workspace.active.id==='c2'&&workspace.cells().every(cell=>{const inputs=cell.chart.indicators().find(h=>h.nativeType==='ema').inputValues();return inputs.color==='#f5a623'&&JSON.parse(inputs.additionalLines)[0]?.length===60});
      first.chart.addNativeIndicator('rsi',{inputs:{length:7}});first.chart.addNativeIndicator('rsi',{inputs:{length:21}});
      second.chart.addNativeIndicator('rsi');second.chart.addNativeIndicator('rsi');await settle();
      const periods=workspace.cells().map(cell=>cell.chart.indicators().filter(h=>h.nativeType==='rsi').map(h=>h.inputValues().length));
      const source=['//@version=6','indicator("Source study",overlay=true)','length=input.int(3,"Length")','plot(ta.ema(close,length))'].join(String.fromCharCode(10));
      const a=first.chart.addIndicator(source,{language:'pine'}),b=second.chart.addIndicator(source,{language:'pine'});
      const different=second.chart.addIndicator(source+'\\n// a different source with the same title',{language:'pine',inputs:{length:5}});
      await waitFor(()=>a.inputs.length&&b.inputs.length&&different.inputs.length);await settle();
      a.setInput('length',11);await waitFor(()=>b.inputValues().length===11);await settle();
      return {migrated,periods,sourceShared:b.inputValues().length===11,separateSource:different.inputValues().length===5,errors};
    `)
    assert.deepEqual(result, { migrated: true, periods: [[7, 21], [7, 21]], sourceShared: true, separateSource: true, errors: [] })
  } finally { await page.close(); await browser.close() }
})
