import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after } from 'node:test'
import ts from 'typescript'
import { browserSession } from './helpers/browserSession.mjs'

function setup() {
  const descriptors = new Map(), instances = [], output = []
  for (const type of ['sma', 'ema']) descriptors.set(type, {
    type, shortTitle: type.toUpperCase(), overlay: true, paneHint: 'price',
    inputsSchema: () => [{ key: 'length', type: 'int', defval: 20 }],
    defaultInputs: () => ({ length: 20, source: 'Close', offset: 0, color: '#3786ff' }),
    create() {
      const state = { updates: 0, stopped: 0, suspended: 0, bars: 0 }
      instances.push(state)
      const emit = () => state.ctx.emit({ series: [{ id: 'same-native-series-id', title: type, kind: 'line', points: [], style: { color: state.values.color } }] })
      return {
        start(ctx, values) { state.ctx = ctx; state.values = values; emit() },
        setInputs(values) { state.values = values; state.updates++; emit() },
        onBars() { state.bars++; emit() }, onViewport() {},
        suspend() { state.suspended++ }, resume: emit, stop() { state.stopped++ },
      }
    },
  })
  const code = ts.transpileModule(readFileSync(new URL('../src/modules/chartWorkspace/movingAverages.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  new Function('require', 'exports', code)(() => ({ getNativeIndicator: type => descriptors.get(type), registerNativeIndicator: descriptor => descriptors.set(descriptor.type, descriptor) }), exports)
  exports.registerMovingAverageDefinitions()
  return { ...exports, descriptors, instances, output, context: { id: 'ma1', emit: value => output.push(value) } }
}

test('moving averages retain legacy inputs and safely read saved additional lines', () => {
  const { movingAverageLines } = setup()
  const legacy = { length: 120, source: 'Open', offset: -2, color: '#ff0000' }
  assert.deepEqual(movingAverageLines(legacy), [{ id: 'primary', ...legacy, width: 1, visible: true }])
  assert.deepEqual(movingAverageLines({ ...legacy, additionalLines: '{invalid' }), [{ id: 'primary', ...legacy, width: 1, visible: true }])
  const lines = movingAverageLines({ ...legacy, additionalLines: JSON.stringify([
    { id: 'primary', length: 200, color: '#00ff00' }, { id: 'primary', length: 60 },
  ]) })
  assert.deepEqual(lines.map(line => line.length), [120, 200, 60])
  assert.ok(lines.every(line => line.source === 'Open'))
  assert.equal(new Set(lines.map(line => line.id)).size, 3)
  assert.deepEqual(movingAverageLines({ width: 3, additionalLines: JSON.stringify([
    { width: 0 }, { width: 99 }, { width: 'invalid' }, { width: 0.5 },
  ]) }).map(line => line.width), [3, 0.5, 5, 1, 0.5])
})

test('each average line owns its native inputs and stable series while updates are batched', () => {
  const { descriptors, registerMovingAverageDefinitions, instances, output, context } = setup()
  const descriptor = descriptors.get('ema')
  registerMovingAverageDefinitions(); assert.equal(descriptors.get('ema'), descriptor)
  const instance = descriptor.create(), inputs = { ...descriptor.defaultInputs(), width: 3, additionalLines: JSON.stringify([
    { id: 'slow', length: 120, source: 'Open', offset: 1, color: '#ff0000', width: 5 },
    { id: 'long', length: 200, source: 'High', offset: -2, color: '#00ff00', width: 1 },
  ]) }
  instance.start(context, inputs)
  assert.equal(output.length, 1)
  assert.deepEqual(instances.map(child => child.values.length), [20, 120, 200])
  assert.deepEqual(instances.map(child => child.values.source), ['Close', 'Close', 'Close'])
  assert.deepEqual(instances.map(child => child.values.offset), [0, 1, -2])
  assert.equal(new Set(output.at(-1).series.map(series => series.id)).size, 3)
  assert.deepEqual(output.at(-1).series.map(series => series.style.width), [3, 5, 1])
  const ids = output.at(-1).series.map(series => series.id)
  instance.setInputs({ color: '#123456' })
  assert.deepEqual(instances.map(child => child.updates), [1, 0, 0])
  assert.deepEqual(output.at(-1).series.map(series => series.id), ids)
  instance.setInputs({ source: 'Low' })
  assert.deepEqual(instances.map(child => child.values.source), ['Low', 'Low', 'Low'])
  instance.onBars(); assert.deepEqual(instances.map(child => child.bars), [1, 1, 1])
  const before = output.length
  instance.suspend(); instance.onBars(); assert.equal(output.length, before)
  instance.resume(); assert.equal(output.length, before + 1)
  instance.setInputs({ additionalLines: '[]' })
  assert.deepEqual(instances.map(child => child.stopped), [0, 1, 1])
  assert.equal(output.at(-1).series.length, 1)
  instance.stop(); assert.deepEqual(instances.map(child => child.stopped), [1, 1, 1])
})

test('MA and EMA preserve individual visibility and apply shared opacity without changing line data', () => {
  const { descriptors, movingAverageLines, movingAverageOpacity, output, context, instances } = setup()
  assert.deepEqual([undefined, -1, 0, 45, 100, 150, NaN, '25'].map(opacity => movingAverageOpacity({ opacity })), [100, 0, 0, 45, 100, 100, 100, 100])
  for (const type of ['sma', 'ema']) {
    const descriptor = descriptors.get(type), instance = descriptor.create()
    const additional = { id: 'slow', length: 60, offset: -2, color: '#ff0000', width: 4, visible: false }
    const inputs = { ...descriptor.defaultInputs(), opacity: 45, additionalLines: JSON.stringify([additional]) }
    assert.equal(inputs.width, 1)
    assert.equal(descriptor.inputsSchema().find(input => input.key === 'width').type, 'float')
    instance.start(context, inputs)
    const initial = output.at(-1).series
    assert.equal(initial[0].style.width, 1)
    assert.deepEqual(initial.map(series => series.visible), [true, false])
    assert.deepEqual(initial.map(series => series.style.color), ['rgba(55, 134, 255, 0.45)', 'rgba(255, 0, 0, 0.45)'])
    instance.setInputs({ visible: false, opacity: 0 })
    assert.ok(output.at(-1).series.every(series => series.visible === false && series.style.color.endsWith(', 0)')))
    instance.setInputs({ visible: true, opacity: 100, additionalLines: JSON.stringify([{ ...additional, visible: true }]) })
    const restored = output.at(-1).series
    assert.deepEqual(restored.map(series => series.visible), [true, true])
    assert.deepEqual(restored.map(series => series.style.color), ['#3786ff', '#ff0000'])
    assert.deepEqual(restored.map(series => series.id), initial.map(series => series.id))
    assert.deepEqual(restored.map(series => series.points), initial.map(series => series.points))
    assert.deepEqual(movingAverageLines({ ...inputs, visible: false }).map(line => line.visible), [false, false])
    assert.ok(instances.every(child => child.stopped === 0))
    instance.stop()
    instances.length = 0
  }
})

let session
after(async () => { await session?.close() })
const browserOptions = { timeout: 45_000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER }

test('multi-chart EMA settings read their own cell and cancel never replaces another chart’s lines', browserOptions, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    const result = await page.evaluate(`
      const {VelaWorkspace}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const {registerMovingAverageDefinitions}=await import('/src/modules/chartWorkspace/movingAverages.ts');
      const {installIndicatorHelp}=await import('/src/modules/chartWorkspace/indicatorHelp.ts');
      const host=document.createElement('div');host.style.cssText='width:1100px;height:740px';document.body.append(host);
      const bars=Array.from({length:150},(_,i)=>({time:Date.UTC(2026,0,1)+i*3600000,open:90+i,high:104+i,low:85+i,close:100+i,volume:10}));
      const workspace=new VelaWorkspace(host,{layout:'2h',symbol:'TEST',timeframe:'60',data:bars,live:false,volume:false,persist:false,renderer:WorkspaceRenderer});
      registerMovingAverageDefinitions();
      const off=installIndicatorHelp(host,()=>workspace), settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const [first,second]=workspace.cells();await Promise.all(workspace.cells().map(c=>c.chart.ready()));
      const a=first.chart.addNativeIndicator('ema'),b=second.chart.addNativeIndicator('ema');
      a.setInputs({length:10,color:'#00ff00'});b.setInputs({length:20,color:'#3786ff'});
      const open=async cell=>{const handle=cell.chart.indicators().find(h=>h.nativeType==='ema'),end=performance.now()+5000;while(true){WorkspaceRenderer.forHost(cell.host).openIndicatorSettings(handle.id);await settle();if(host.querySelector('.cw-ma-settings'))return;if(performance.now()>end)throw Error('EMA settings did not open');await new Promise(resolve=>setTimeout(resolve,20))}};
      const lengths=()=>[...host.querySelectorAll('.cw-ma-row:not(.cw-ma-head) input[data-field=length]')].map(input=>Number(input.value));
      const close=index=>host.querySelectorAll('.vela-ind-dialog .vela-dialog-footer button')[index].click();
      try{
        await open(second);document.querySelector('.cw-ma-add').click();await settle();close(2);await settle();
        const saved={...b.inputValues()},firstBefore={...a.inputValues()};
        await open(second);const reopened=lengths();close(1);await settle();
        const cancelled={...b.inputValues()};
        await open(first);const ownFirst=lengths();close(1);await settle();
        return {ids:[a.id,b.id],reopened,saved,cancelled,ownFirst,firstBefore,firstAfter:a.inputValues()};
      }finally{off();workspace.destroy();host.remove()}
    `)
    assert.equal(result.ids[0], result.ids[1], 'native indicator IDs are local to each chart')
    assert.deepEqual(result.reopened, [20,60])
    assert.deepEqual(result.cancelled, result.saved)
    assert.deepEqual(result.ownFirst, [10])
    assert.deepEqual(result.firstAfter, result.firstBefore)
  } finally { await page.close() }
})

test('EMA 60 survives pooled charts, market/view changes, visibility and JSON layout restoration', browserOptions, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    const result = await page.evaluate(`
      const {VelaWorkspace}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const {registerMovingAverageDefinitions}=await import('/src/modules/chartWorkspace/movingAverages.ts');
      const host=document.createElement('div');host.style.cssText='width:1100px;height:740px';document.body.append(host);
      const bars=(step=3600000)=>Array.from({length:300},(_,i)=>({time:Date.UTC(2026,0,1)+i*step,open:90+i*.2,high:104+i*.2,low:85+i*.2,close:100+i*.2,volume:10}));
      const provider={listSymbols:async()=>[],getSymbolInfo:async ticker=>({ticker,tickerid:'test:'+ticker,timezone:'UTC',session:'24x7'}),getBars:async(_symbol,tf)=>bars(Number(tf)*60000),subscribe:()=>()=>{}};
      const options={symbol:'test:TEST',timeframe:'60',live:false,volume:false,persist:false,renderer:WorkspaceRenderer,providers:{test:()=>provider}};
      const workspace=new VelaWorkspace(host,{...options,layout:'2h'});
      registerMovingAverageDefinitions();
      const expected=new Map(),checked=[],settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const bounded=(promise,label)=>{let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('EMA lifecycle timed out: '+label+' after '+JSON.stringify(checked))),2000)})]).finally(()=>clearTimeout(timer))};
      for(const [i,cell] of workspace.cells().entries()){
        await cell.chart.ready();const handle=cell.chart.addNativeIndicator('ema');
        handle.setInputs({length:i?30:20,source:i?'Open':'Close',width:1,opacity:80,additionalLines:JSON.stringify([{id:'slow',length:i?90:60,offset:0,color:'#f5a623',width:2,visible:true}])});
        expected.set(cell.id,handle.inputValues());
      }
      const verify=async label=>{
        await bounded(Promise.all(workspace.cells().map(c=>c.chart.ready())),label);await settle();
        for(const cell of workspace.cells()){
          if(!expected.has(cell.id))continue;
          const h=cell.chart.indicators().find(h=>h.nativeType==='ema');
          checked.push({label,id:cell.id,inputs:JSON.stringify(h?.inputValues())===JSON.stringify(expected.get(cell.id)),painted:WorkspaceRenderer.forHost(cell.host).readFeature('opentrading.indicatorPicking').geometry(h?.id).length});
        }
      };
      try{
        for(const layout of ['4','1','2v','2h']){workspace.setLayout(layout);await verify('grid '+layout)}
        workspace.setActiveCell('c2');workspace.setLayout('1');await verify('active chart to single');
        workspace.setLayout('2h');await verify('active chart returns to dual');
        const active=workspace.active;
        await bounded(active.chart.setMarket({symbol:'test:OTHER',timeframe:'15'}),'setMarket');await verify('symbol and timeframe');
        for(const style of ['line','candles']){active.setPriceStyle(style);await verify('price style '+style)}
        active.chart.setVisibleRange({from:bars(900000)[230].time,to:bars(900000)[290].time});await verify('viewport');
        const indicator=active.chart.indicators().find(h=>h.nativeType==='ema');indicator.setVisible(false);await settle();indicator.setVisible(true);await verify('hide and show');
        const snapshot=JSON.parse(JSON.stringify(workspace.getState()));
        indicator.setInputs({additionalLines:'[]'});workspace.applyState(snapshot);await verify('restore in place');
        workspace.setLayout('4');workspace.applyState(snapshot);await verify('restore rebuilt grid');
        const saved=JSON.parse(JSON.stringify(workspace.getState()));workspace.destroy();
        const recreated=new VelaWorkspace(host,options);
        try{recreated.applyState(saved);await bounded(Promise.all(recreated.cells().map(c=>c.chart.ready())),'recreated');await settle();
          for(const cell of recreated.cells()){const h=cell.chart.indicators().find(h=>h.nativeType==='ema');checked.push({label:'new workspace from saved JSON',id:cell.id,inputs:JSON.stringify(h?.inputValues())===JSON.stringify(expected.get(cell.id)),painted:WorkspaceRenderer.forHost(cell.host).readFeature('opentrading.indicatorPicking').geometry(h?.id).length})}
        }finally{recreated.destroy()}
        return checked;
      }finally{workspace.destroy();host.remove()}
    `)
    assert.ok(result.length >= 20)
    for (const check of result) {
      assert.equal(check.inputs, true, JSON.stringify(check))
      assert.equal(check.painted, 2, JSON.stringify(check))
    }
  } finally { await page.close() }
})

test('MA and EMA edit compact rows in a fixed dialog, cancel/reset, and restore their saved layout', browserOptions, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    const result = await page.evaluate(`
      const {VelaWorkspace, getNativeIndicator} = await import('/test/helpers/nativeIndicatorsPage.ts');
      const {WorkspaceRenderer} = await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const {registerMovingAverageDefinitions} = await import('/src/modules/chartWorkspace/movingAverages.ts');
      const {installIndicatorHelp} = await import('/src/modules/chartWorkspace/indicatorHelp.ts');
      const {localizeChart} = await import('/src/modules/chartWorkspace/localize.ts');
      const i18n = (await import('/src/i18n/index.ts')).default; i18n.global.locale.value='zh-CN';
      const theme = (await import('/src/composables/useTheme.ts')).useTheme().theme; theme.value='dark';
      await import('/src/style.css');await import('/src/views/ChartWorkspace.vue');
      const shell=document.createElement('section');shell.className='chart-workspace';shell.style.cssText='position:fixed;inset:0;width:1100px;height:740px';
      const host=document.createElement('div');host.className='cw-chart';shell.append(host);document.body.append(shell);
      const bars=Array.from({length:350},(_,i)=>({time:Date.UTC(2026,0,1)+i*3600000,open:90+i*.2,high:104+i*.2,low:85+i*.2,close:100+i*.2,volume:10}));
      const workspace=new VelaWorkspace(host,{symbol:'TEST',timeframe:'60',data:bars,live:false,volume:false,watermark:false,persist:false,renderer:WorkspaceRenderer});
      const originals=new Map(['sma','ema'].map(type=>[type,getNativeIndicator(type)]));
      registerMovingAverageDefinitions();
      // Constructing another chart must preserve the app's multi-line definitions.
      const siblingHost=document.createElement('div');shell.append(siblingHost);
      const sibling=new VelaWorkspace(siblingHost,{symbol:'TEST',timeframe:'60',data:bars,live:false,volume:false,persist:false});
      await sibling.active.chart.ready();sibling.destroy();siblingHost.remove();
      const offHelp=installIndicatorHelp(host,()=>workspace), offLocale=localizeChart(host);
      const chart=workspace.active.chart, renderer=WorkspaceRenderer.forHost(workspace.active.host);
      const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const rows=()=>[...host.querySelectorAll('.cw-ma-row:not(.cw-ma-head)')];
      const open=async handle=>{const end=performance.now()+5000;while(true){renderer.openIndicatorSettings(handle.id);await settle();if(host.querySelector('.vela-ind-dialog'))return;if(performance.now()>end)throw Error('Indicator settings unavailable: '+host.innerText);await new Promise(resolve=>setTimeout(resolve,30));}};
      const change=(index,field,value)=>{const control=rows()[index].querySelector('[data-field='+field+']');if(field==='width'||field==='color'){control.click();rows()[index].querySelector('[data-'+field+'="'+value+'"]').click();}else{control.value=value;control.dispatchEvent(new Event('change',{bubbles:true}));}};
      const setOpacity=value=>{const control=host.querySelector('[data-ma-opacity]');control.value=String(value);control.dispatchEvent(new Event('input',{bubbles:true}));};
      const toggle=index=>rows()[index].querySelector('.cw-ma-visibility').click();
      const shown=()=>renderer.readFeature('opentrading.indicatorPicking').geometry(currentId);
      let currentId;
      const footer=index=>host.querySelectorAll('.vela-ind-dialog .vela-dialog-footer button')[index].click();
      const renderOutput=(descriptor,inputs)=>{let result;const instance=descriptor.create();instance.start({id:'expected',symbol:'TEST',timeframe:'60',live:false,bars:()=>bars,emit:output=>result=output,pushData(){},setStatus(){}},inputs);instance.stop();return result;};
      const checked=[];
      try{
        for(const type of ['sma','ema']){
          const handle=chart.addNativeIndicator(type);handle.setInputs({length:20,source:'Close',offset:0,color:'#3786ff'});
          currentId=handle.id;
          await open(handle);
          const initialHeight=host.querySelector('.vela-ind-dialog').offsetHeight;
          const initialOpacity=host.querySelector('[data-ma-opacity]').value;
          const initialWidth=rows()[0].querySelector('[data-field=width]').value;
          const sourceBounds=host.querySelector('.cw-ma-source').getBoundingClientRect(),opacityBounds=host.querySelector('.cw-ma-opacity').getBoundingClientRect();
          const opacityBesideSource=Math.abs(sourceBounds.top-opacityBounds.top)<2&&opacityBounds.left>sourceBounds.right;
          const compact=rows().every(row=>[...row.querySelectorAll('input,select')].every(control=>Math.abs(control.getBoundingClientRect().top-row.querySelector('input').getBoundingClientRect().top)<2));
          host.querySelector('.cw-ma-add').click();host.querySelector('.cw-ma-add').click();
          const addedWidths=rows().map(row=>row.querySelector('[data-field=width]').value);
          const widthTrigger=rows()[0].querySelector('[data-field=width]');widthTrigger.click();await settle();
          const widthMenu=rows()[0].querySelector('.cw-ma-width-menu'),menuBounds=widthMenu.getBoundingClientRect();
          const visualWidths=[...widthMenu.querySelectorAll('button svg path')].map(path=>Number(path.getAttribute('stroke-width')));
          const menuVisible=widthMenu.matches(':popover-open')&&menuBounds.width>200&&menuBounds.left>=0&&menuBounds.right<=innerWidth;
          const noPxLabels=!/px/i.test(widthMenu.textContent+widthTrigger.textContent)&&!rows()[0].querySelector('select[data-field=width]');
          widthMenu.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));
          const keyboardFocus=document.activeElement.dataset.width==='2';
          widthMenu.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await settle();
          const escapeKeptDialog=!!host.querySelector('.vela-ind-dialog')&&!widthMenu.matches(':popover-open')&&document.activeElement===widthTrigger;
          change(1,'length','50');change(2,'length','200');change(1,'offset','1');change(2,'color','#ff0000');
          change(0,'width','0.5');change(1,'width','4');change(2,'width','5');
          const sourceControl=host.querySelector('[data-ma-source]');sourceControl.value='Open';sourceControl.dispatchEvent(new Event('change',{bubbles:true}));await settle();
          const multiHeight=host.querySelector('.vela-ind-dialog').offsetHeight;
          setOpacity(45);await settle();
          const preview=renderer.readFeature('opentrading.indicatorPicking').geometry(handle.id);
          const previewWidths=preview.map(line=>line.width);
          const previewColors=preview.map(line=>line.points.find(Boolean)?.color);
          const opacityReadout=host.querySelector('.cw-ma-opacity output').textContent;
          toggle(0);toggle(1);await settle();
          const independentlyHidden=rows().length===3&&shown().length===1&&shown()[0].width===5;
          const hiddenStates=rows().map(row=>row.querySelector('.cw-ma-visibility').getAttribute('aria-pressed'));
          toggle(0);toggle(1);await settle();const allShown=shown().length===3;
          toggle(1);await settle();
          const before=JSON.parse(JSON.stringify(handle.inputValues()));
          const output=renderOutput(getNativeIndicator(type),before);
          const extras=JSON.parse(before.additionalLines), lines=[before,...extras];
          const maths=output.series.every((series,index)=>JSON.stringify(series.points)===JSON.stringify(renderOutput(originals.get(type),{...lines[index],source:before.source}).series[0].points));
          const uniqueIds=new Set(output.series.map(series=>series.id)).size===3;
          footer(2);await settle();
          await open(handle);rows()[0].querySelector('.cw-ma-remove').click();await settle();const promoted=Number(rows()[0].querySelector('[data-field=length]').value);
          const promotedWidth=Number(rows()[0].querySelector('[data-field=width]').value);
          const promotedHidden=rows()[0].querySelector('.cw-ma-visibility').getAttribute('aria-pressed')==='false';
          setOpacity(10);toggle(0);await settle();
          footer(1);await settle();const cancelled=JSON.stringify(handle.inputValues())===JSON.stringify(before);
          await open(handle);footer(0);await settle();const reset=rows().length===1&&rows()[0].querySelector('[data-field=length]').value==='20'&&rows()[0].querySelector('[data-field=width]').value==='1'&&host.querySelector('[data-ma-opacity]').value==='100'&&rows()[0].querySelector('.cw-ma-visibility').getAttribute('aria-pressed')==='true';footer(1);await settle();
          const resetCancelled=JSON.stringify(handle.inputValues())===JSON.stringify(before);
          const state=workspace.getState();handle.setInputs({additionalLines:'[]'});workspace.applyState(state);await settle();
          const restored=chart.indicators().find(item=>item.nativeType===type);await open(restored);
          const savedLengths=rows().map(row=>Number(row.querySelector('[data-field=length]').value));
          const savedWidths=rows().map(row=>Number(row.querySelector('[data-field=width]').value));
          const savedVisibility=rows().map(row=>row.querySelector('.cw-ma-visibility').getAttribute('aria-pressed'));
          const savedOpacity=host.querySelector('[data-ma-opacity]').value;
          const geometry=renderer.readFeature('opentrading.indicatorPicking').geometry(restored.id);
          checked.push({type,initialHeight,multiHeight,initialOpacity,initialWidth,addedWidths,visualWidths,menuVisible,noPxLabels,keyboardFocus,escapeKeptDialog,opacityBesideSource,compact,maths,uniqueIds,previewWidths,previewColors,opacityReadout,independentlyHidden,hiddenStates,allShown,promoted,promotedWidth,promotedHidden,cancelled,reset,resetCancelled,savedLengths,savedWidths,savedVisibility,savedOpacity,restoredWidths:geometry.map(line=>line.width),sharedSource:host.querySelectorAll('[data-ma-source]').length===1&&host.querySelector('[data-ma-source]').value==='Open',paintedLines:geometry.length});
          footer(2);await settle();
        }
        return checked;
      }finally{offHelp();offLocale();workspace.destroy();shell.remove();}
    `)
    for (const item of result) {
      assert.ok(item.initialHeight > 0 && item.initialHeight <= 440, JSON.stringify(item));assert.ok(item.multiHeight >= item.initialHeight && item.multiHeight <= 440, JSON.stringify(item))
      assert.equal(item.compact, true, JSON.stringify(item));assert.equal(item.maths, true, JSON.stringify(item));assert.equal(item.uniqueIds, true, JSON.stringify(item))
      assert.deepEqual(item.previewWidths, [0.5, 4, 5]);assert.equal(item.promotedWidth, 4)
      assert.equal(item.initialWidth, '1');assert.deepEqual(item.addedWidths, ['1', '1', '1'])
      assert.deepEqual(item.visualWidths, [0.5, 1, 2, 3, 4, 5]);assert.equal(item.menuVisible, true);assert.equal(item.noPxLabels, true)
      assert.equal(item.keyboardFocus, true);assert.equal(item.escapeKeptDialog, true)
      assert.equal(item.initialOpacity, '100');assert.equal(item.opacityBesideSource, true)
      assert.deepEqual(item.previewColors, ['rgba(55, 134, 255, 0.45)', 'rgba(245, 166, 35, 0.45)', 'rgba(255, 0, 0, 0.45)'])
      assert.equal(item.opacityReadout, '45%');assert.equal(item.independentlyHidden, true);assert.equal(item.allShown, true)
      assert.deepEqual(item.hiddenStates, ['false', 'false', 'true']);assert.equal(item.promotedHidden, true)
      assert.equal(item.promoted, 50, JSON.stringify(item));assert.equal(item.cancelled, true, JSON.stringify(item));assert.equal(item.reset, true, JSON.stringify(item));assert.equal(item.resetCancelled, true, JSON.stringify(item))
      assert.deepEqual(item.savedLengths, [20, 50, 200]);assert.equal(item.paintedLines, 2)
      assert.deepEqual(item.savedWidths, [0.5, 4, 5]);assert.deepEqual(item.restoredWidths, [0.5, 5])
      assert.deepEqual(item.savedVisibility, ['true', 'false', 'true']);assert.equal(item.savedOpacity, '45')
      assert.equal(item.sharedSource, true)
    }
  } finally { await page.close() }
})
