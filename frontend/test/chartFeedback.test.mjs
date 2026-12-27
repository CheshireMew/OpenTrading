import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { browserSession } from './helpers/browserSession.mjs'

let session
after(async () => { await session?.close() })
const browser = { timeout: 45000, skip: !process.env.OPENTRADING_TEST_BROWSER }
async function page() {
  session ??= await browserSession()
  const page = await session.page(await session.context()); await page.viewport(1440, 900)
  await mountFeedback(page)
  return page
}

async function mountFeedback(page) {
  await page.evaluate(`
    const {VelaWorkspace}=await import('/test/helpers/nativeIndicatorsPage.ts');
    const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
    const {registerWorkspaceDrawingDefaults}=await import('/src/modules/chartWorkspace/drawingDefaults.ts');
    const {bindWorkspaceRenderer}=await import('/src/modules/chartWorkspace/persistence.ts');
    const {installIndicatorHelp}=await import('/src/modules/chartWorkspace/indicatorHelp.ts');
    const {installDrawingSettings}=await import('/src/modules/chartWorkspace/drawingSettings.ts');
    const {workspaceDrawingOptions}=await import('/src/modules/chartWorkspace/drawingToolCatalog.ts');
    const {installDrawingToolbarUtilities}=await import('/src/modules/chartWorkspace/drawingToolbarUtilities.ts');
    const {registerMovingAverageDefinitions}=await import('/src/modules/chartWorkspace/movingAverages.ts');
    const shell=document.createElement('div');shell.style.cssText='position:fixed;inset:0';document.body.append(shell);
    const start=Date.UTC(2026,10,2),step=300000;
    const bars=Array.from({length:300},(_,i)=>({time:start+i*step,open:100+i/10,close:101+i/10,low:99+i/10,high:102+i/10,volume:50,closeTime:start+(i+1)*step,closed:true}));
    const info={id:'binance:spot:BTCUSDT',ticker:'BTCUSDT',tickerid:'opentrading:binance:spot:BTCUSDT',symbol:'BTCUSDT',exchange:'binance',currency:'USDT',session:'24x7',timezone:'Etc/UTC',timeframes:['1m','5m','15m','30m','1h','4h','1d','1w','1M']};
    const provider={listSymbols:async()=>[{ticker:info.id,description:'Bitcoin'}],getSymbolInfo:async()=>info,getBars:async()=>bars,resolve:async()=>info,subscribe:()=>()=>{}};
    const workspace=new VelaWorkspace(shell,{layout:'1',symbol:'opentrading:binance:spot:BTCUSDT',timeframe:'5',data:bars,live:false,volume:false,persist:false,renderer:WorkspaceRenderer,watermark:false,providers:{opentrading:()=>provider},animations:{pan:false,zoom:false,autoscale:false},drawings:workspaceDrawingOptions()});
    registerWorkspaceDrawingDefaults();registerMovingAverageDefinitions();
    const chart=workspace.active.chart;await chart.ready();bindWorkspaceRenderer(chart,workspace.active.host);
    const off=installIndicatorHelp(shell,()=>workspace);
    const offDrawingSettings=installDrawingSettings(shell,()=>workspace);
    const offDrawingUtilities=installDrawingToolbarUtilities(shell,()=>workspace);
    window.feedback={workspace,chart,bars,start,step,shell,cleanup:()=>{offDrawingUtilities();offDrawingSettings();off();workspace.destroy();shell.remove()}};
  `)
}

test('rectangle fill follows the brush and both colors survive a reload for previews and new rectangles', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,bars}=window.feedback, drawings=chart.drawings;
      const anchors=[{time:bars[240].time,price:123},{time:bars[260].time,price:128}];
      const old=drawings.add('box',{anchors}), box=drawings.add('box',{anchors});
      drawings.openSettings(box.id);
      const toolbar=document.querySelector('.vela-dpop');
      const brush=toolbar.querySelector('[data-tip="Line color"]');
      const order=[brush,brush.nextElementSibling,brush.nextElementSibling.nextElementSibling].map(el=>el.dataset.tip);
      for(const [tip,color] of [['Line color','#3786ff'],['Fill','#f5a623']]){
        const trigger=toolbar.querySelector('[data-tip="'+tip+'"]');
        trigger.click();
        document.querySelector('.cw-preset-colors [data-color="'+color+'"]').click();
        if(tip==='Fill'){
          const opacity=document.querySelector('input[aria-label="Opacity"]');
          opacity.value='40';opacity.dispatchEvent(new Event('input'));
        }
        trigger.click();
      }
      drawings.update(old.id,{anchors:anchors.map(a=>({...a,price:a.price-2}))});
      const next=drawings.add('box',{anchors});
      return {order,next:next.style,old:drawings.all().find(d=>d.id===old.id).style,saved:drawings.toJSON()};
    `)
    assert.deepEqual(result.order,['Line color','Fill','Line width'])
    assert.equal(result.next.lineColor,'#3786ff')
    assert.equal(result.next.fillColor,'#f5a62366')
    assert.equal(result.old.lineColor,'#787878')
    assert.equal(result.old.fillColor,'#78787814')
    await p.evaluate('window.feedback.cleanup()')
    await p.navigate(session.origin + '/__tests__/blank')
    await mountFeedback(p)
    const origin = await p.evaluate(`
      const {chart,workspace}=window.feedback;
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      chart.drawings.fromJSON(input);
      chart.on('drawing:draft',({doc})=>{if(doc) window.feedback.preview=doc.style});
      chart.drawings.setTool('box');
      const rect=WorkspaceRenderer.forHost(workspace.active.host).cursorSurface.canvas.getBoundingClientRect();
      return {x:rect.left,y:rect.top};
    `,result.saved)
    for (const [x,y] of [[240,220],[390,330]]) {
      await p.mouse('mouseMoved',origin.x+x,origin.y+y)
      await p.mouse('mousePressed',origin.x+x,origin.y+y,1)
      await p.mouse('mouseReleased',origin.x+x,origin.y+y)
    }
    const {preview,drawings}=await p.evaluate('return {preview:window.feedback.preview,drawings:window.feedback.chart.drawings.all()}')
    assert.deepEqual(preview,result.next)
    assert.equal(drawings.length,4)
    assert.deepEqual(drawings.at(-1).style,result.next)
    assert.deepEqual(drawings[0].style,result.old)
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('midlines draw in the parent shape, survive edits/undo/clone/reload, and expose native controls', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,bars}=window.feedback;
      const {createDrawing,deserializeDrawing}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const {midlinePoints}=await import('/src/modules/chartWorkspace/drawingExtensions.ts');
      const proto=CanvasRenderingContext2D.prototype,originalStroke=proto.stroke;let paintedMidlines=0;
      proto.stroke=function(...args){if(!this.canvas.dataset?.manualMidlineTest&&this.strokeStyle==='#ab23ef')paintedMidlines++;return originalStroke.apply(this,args)};
      const proj={xOf:t=>t/300000,yOf:p=>1000-p,paneIdAtY:()=> 'price',pxToPoint:()=>({time:0,price:0}),width:1200,height:700};
      const checks=[];
      for(const type of ['parallelchannel','box','datepricerange']) {
        const anchors=[{time:bars[200].time,price:110},{time:bars[240].time,price:130},...(type==='parallelchannel'?[{time:bars[220].time,price:140}]:[])];
        const doc=chart.drawings.add(type,{anchors,props:{midline:{enabled:true,color:'#ab23ef',width:2,lineStyle:'dotted'}}}).serialize();
        const drawing=deserializeDrawing(doc);const points=midlinePoints(drawing,proj);
        const expected=type==='parallelchannel'?[880,860]:[880,880];
        checks.push({type,ys:[points[1],points[3]],expected,saved:doc.props.midline});
        const before=new Set(chart.drawings.all().map(d=>d.id));chart.drawings.clone(doc.id);checks.at(-1).cloned=chart.drawings.all().find(d=>!before.has(d.id)).props.midline;
        chart.drawings.update(doc.id,{props:{...doc.props,midline:{...doc.props.midline,color:'#ff4455'}}});chart.drawings.undo();
        checks.at(-1).undone=chart.drawings.all().find(d=>d.id===doc.id).props.midline.color;
        const canvas=document.createElement('canvas');canvas.dataset.manualMidlineTest='1';const ctx=canvas.getContext('2d');let strokes=0;const stroke=ctx.stroke.bind(ctx);ctx.stroke=()=>{strokes++;stroke()};drawing.paintWorkspace(ctx,proj);checks.at(-1).strokes=strokes;
      }
      const saved=chart.drawings.toJSON();chart.drawings.fromJSON(saved);
      chart.drawings.openSettings(saved.drawings[0].id);await new Promise(r=>setTimeout(r,80));
      document.querySelector('.vela-dpop button[data-tip="Settings"]')?.click();await new Promise(r=>setTimeout(r,40));
      const dialog=document.querySelector('.cw-drawing-settings');
      const tabs=[...dialog.querySelectorAll('[role=tab]')].map(el=>el.textContent);
      const middle=dialog.querySelector('input[data-drawing-setting="midline.enabled"]');middle?.click();
      const toggled=chart.drawings.all().find(d=>d.id===saved.drawings[0].id).props.midline.enabled;
      dialog.querySelector('.cw-drawing-cancel').click();
      const cancelled=chart.drawings.all().find(d=>d.id===saved.drawings[0].id).props.midline.enabled;
      chart.drawings.openSettings(saved.drawings[0].id);document.querySelector('.vela-dpop button[data-tip="Settings"]')?.click();
      const controls=[...document.querySelectorAll('[data-tip],[title],[aria-label]')].map(el=>el.getAttribute('data-tip')||el.getAttribute('title')||el.getAttribute('aria-label'));
      proto.stroke=originalStroke;
      return {checks,restored:chart.drawings.toJSON().drawings.map(d=>d.props?.midline),controls,paintedMidlines,tabs,toggled,cancelled};
    `)
    for (const check of result.checks) {
      assert.deepEqual(check.ys, check.expected, check.type)
      assert.deepEqual(check.cloned, check.saved)
      assert.equal(check.undone, '#ab23ef')
      assert.equal(check.strokes, 1)
    }
    assert.ok(result.restored.every(item => item.enabled && item.color === '#ab23ef'))
    assert.ok(result.controls.some(label => /Midline|中线/.test(label)))
    assert.deepEqual(result.tabs, ['Style','Text','Coordinates','Visibility'])
    assert.equal(result.toggled, false)
    assert.equal(result.cancelled, true)
    assert.ok(result.paintedMidlines > 0, 'The native chart painter must paint the extension on its real canvas')
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('inline Chinese text paints only in its editor across drawing layers and restores on commit or cancel', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {workspace,chart,bars}=window.feedback;
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const layer=WorkspaceRenderer.forHost(workspace.active.host).userDrawings;
      const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const proto=CanvasRenderingContext2D.prototype,fillText=proto.fillText,checks=[];
      let prefix='',painted=0;
      proto.fillText=function(text,...args){if(String(text).startsWith(prefix))painted++;return fillText.call(this,text,...args)};
      const paint=async()=>{painted=0;layer.render();layer.deps.requestDataPaint();await settle();return painted};
      try{
        for(const [index,zIndex] of [undefined,1000000].entries()){
          prefix='重影验证'+index;
          const initial=prefix+'原文',typed=prefix+'输入中文\\n第二行';
          const drawing=chart.drawings.add('text',{anchors:[{time:bars[270].time,price:128}],text:{value:initial,size:'large',bold:true},...(zIndex===undefined?{}:{zIndex})});
          await settle();const before=await paint();
          const interleaved=layer.isInterleaved(layer.drawings.find(item=>item.id===drawing.id));
          layer.editTextInline(drawing.id);const opened=await paint();
          const editor=layer.textEditor.el;
          editor.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:''}));
          editor.value=typed;
          editor.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertCompositionText',data:'中文',isComposing:true}));
          const composing=await paint();
          editor.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'中文'}));
          editor.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}));
          const committed=await paint(),saved=chart.drawings.all().find(item=>item.id===drawing.id).text.value;
          chart.drawings.undo();await settle();const undone=chart.drawings.all().find(item=>item.id===drawing.id).text.value;
          chart.drawings.redo();await settle();
          layer.editTextInline(drawing.id);const cancelEditor=layer.textEditor.el;
          cancelEditor.value=prefix+'取消的修改';cancelEditor.dispatchEvent(new Event('input',{bubbles:true}));
          const cancelPreview=await paint();
          cancelEditor.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
          const cancelled=await paint(),afterCancel=chart.drawings.all().find(item=>item.id===drawing.id).text.value;
          checks.push({interleaved,before,opened,composing,committed,saved,typed,initial,undone,cancelPreview,cancelled,afterCancel,editorClosed:!layer.textEditor});
        }
        return checks;
      }finally{proto.fillText=fillText}
    `)
    assert.deepEqual(result.map(item=>item.interleaved),[true,false])
    for(const item of result){
      assert.ok(item.before>0,JSON.stringify(item))
      assert.equal(item.opened,0,JSON.stringify(item));assert.equal(item.composing,0,JSON.stringify(item));assert.equal(item.cancelPreview,0,JSON.stringify(item))
      assert.ok(item.committed>0&&item.cancelled>0,JSON.stringify(item))
      assert.equal(item.saved,item.typed);assert.equal(item.undone,item.initial);assert.equal(item.afterCancel,item.typed);assert.equal(item.editorClosed,true)
    }
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('channel and rectangle settings apply custom ratios, extension and relative price coordinates, with whole-dialog cancel', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,bars}=window.feedback;
      const {deserializeDrawing}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const {midlinePoints}=await import('/src/modules/chartWorkspace/drawingExtensions.ts');
      const open=async id=>{chart.drawings.openSettings(id);document.querySelector('.vela-dpop button[data-tip="Settings"]').click();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));await Promise.all(document.querySelector('.cw-drawing-settings').parentElement.getAnimations({subtree:true}).map(a=>a.finished.catch(()=>{})))};
      const tab=name=>[...document.querySelectorAll('.cw-drawing-settings [role=tab]')].find(el=>el.textContent===name).click();
      const number=(selector,value)=>{const input=document.querySelector(selector);input.focus();input.value=String(value);input.dispatchEvent(new Event('input',{bubbles:true}));input.blur()};
      const selectExtend=label=>{document.querySelector('[data-drawing-setting="extend"] button').click();[...document.querySelectorAll('.vela-select-item')].find(el=>el.textContent===label).click()};
      const channel=chart.drawings.add('parallelchannel',{anchors:[{time:bars[220].time,price:120},{time:bars[250].time,price:124},{time:bars[235].time,price:127}]});
      const before=structuredClone(chart.drawings.all().find(d=>d.id===channel.id));await open(channel.id);
      const levelRows=document.querySelectorAll('.cw-drawing-channel-level').length;
      document.querySelector('input[data-drawing-setting="channelLevels.0.enabled"]').click();
      number('[data-drawing-setting="channelLevels.0.ratio"] input',-.4);selectExtend('Extend both');
      tab('Coordinates');const barValue=document.querySelector('[data-drawing-coordinate="0.bar"] input').value;
      number('[data-drawing-coordinate="0.price"] input',121);
      const keptOffset=chart.drawings.all().find(d=>d.id===channel.id).anchors[2].price-122.5;
      number('[data-drawing-coordinate="offset"] input',8);
      const edited=chart.drawings.all().find(d=>d.id===channel.id);
      const proj={xOf:t=>(t-bars[200].time)/300000,yOf:p=>1000-p,paneIdAtY:()=> 'price',pxToPoint:()=>({time:0,price:0}),width:1200,height:700};
      const model=deserializeDrawing(edited),geometry=model.geometry(proj),middle=midlinePoints(model,proj);
      tab('Text');const label=document.querySelector('[data-drawing-setting="text.value"] textarea');label.focus();label.value='Temporary label';label.dispatchEvent(new Event('input',{bubbles:true}));label.blur();
      const typed=chart.drawings.all().find(d=>d.id===channel.id).text?.value;
      document.querySelector('.cw-drawing-cancel').click();
      const cancelled=chart.drawings.all().find(d=>d.id===channel.id);
      const box=chart.drawings.add('box',{anchors:[{time:bars[220].time,price:120},{time:bars[250].time,price:125}],props:{midline:{enabled:true,color:'#9264ae',width:1,lineStyle:'solid'}}});
      const unextended=box.serialize();await open(box.id);selectExtend('Extend right');document.querySelector('.cw-drawing-confirm').click();
      const saved=chart.drawings.toJSON();chart.drawings.fromJSON(saved);
      const restored=deserializeDrawing(chart.drawings.all().find(d=>d.id===box.id));
      const ctx=document.createElement('canvas').getContext('2d'),segments=[];let start;
      ctx.moveTo=(x,y)=>{start=[x,y]};ctx.lineTo=(x,y)=>segments.push([...start,x,y]);
      restored.paintWorkspaceShape(ctx,proj);restored.paintWorkspace(ctx,proj);
      return {before,cancelled,typed,levelRows,barValue,keptOffset,edited,middle,segments,geometry,
        extendedHit:restored.hitTest(900,877.5,proj,2),unextendedHit:deserializeDrawing(unextended).hitTest(900,877.5,proj,2),savedBox:restored.serialize()};
    `)
    assert.equal(result.levelRows, 7)
    assert.equal(result.typed,'Temporary label')
    assert.equal(+result.barValue, -79)
    assert.equal(result.keptOffset, 5, JSON.stringify(result))
    assert.equal(result.edited.props.channelLevels[0].ratio, -.4)
    assert.equal(result.edited.props.channelLevels[0].enabled, true)
    assert.equal(result.edited.props.extend, 'both')
    assert.equal(result.geometry.segments.length, 4)
    assert.ok(result.geometry.segments.every(line=>line[0]===0&&line[2]===1200))
    assert.deepEqual(result.middle.slice(1).filter((_,index)=>index%2===0), [875,872])
    assert.deepEqual(result.cancelled, result.before)
    assert.equal(result.savedBox.props.extend, 'right')
    assert.equal(result.extendedHit, true)
    assert.equal(result.unextendedHit, false)
    assert.ok(result.segments.some(line=>line[2]===1200&&line[1]===877.5), 'The middle line must extend with the actual rectangle')
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('drawing visibility follows interval ranges, preserves manual visibility and survives cancel, clone and layout restore', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,workspace,bars}=window.feedback;
      const open=id=>{chart.drawings.openSettings(id);document.querySelector('.vela-dpop button[data-tip="Settings"]').click();[...document.querySelectorAll('.cw-drawing-settings [role=tab]')].find(el=>el.textContent==='Visibility').click()};
      const box=chart.drawings.add('box',{anchors:[{time:bars[240].time,price:122},{time:bars[260].time,price:126}],style:{lineColor:'#9a43e2',lineWidth:2,lineStyle:'solid'}});
      const hidden=chart.drawings.add('box',{anchors:[{time:bars[240].time,price:128},{time:bars[260].time,price:129}]});chart.drawings.show(hidden.id,false);
      const proto=CanvasRenderingContext2D.prototype,stroke=proto.stroke;let paints=0;
      proto.stroke=function(...args){if(this.strokeStyle==='#9a43e2')paints++;return stroke.apply(this,args)};
      const painted=async()=>{paints=0;chart.renderer.applyConfig({});await new Promise(r=>setTimeout(r,45));return paints};
      open(box.id);
      for(const [edge,value] of [['from',5],['to',5]]){const input=document.querySelector('input[type=number][data-drawing-visibility="minutes.'+edge+'"]');input.value=String(value);input.dispatchEvent(new Event('change',{bubbles:true}))}
      document.querySelector('input[data-drawing-setting="visibility.hours.enabled"]').click();document.querySelector('.cw-drawing-confirm').click();
      const initial=chart.drawings.all().find(d=>d.id===box.id),in5=await painted();
      await chart.setMarket({timeframe:'15',data:bars});const in15=await painted(),docIn15=chart.drawings.all().find(d=>d.id===box.id);
      const state=workspace.getState();await workspace.applyState(state);const restoredIn15=await painted();
      await chart.setMarket({timeframe:'60',data:bars});const in60=await painted();
      await chart.setMarket({timeframe:'5',data:bars});const returned=await painted();
      open(box.id);document.querySelector('input[data-drawing-setting="visibility.minutes.enabled"]').click();const whileEditing=await painted();
      document.querySelector('input[data-drawing-setting="visibility.minutes.enabled"]').click();const whileRestoring=await painted();
      document.querySelector('input[data-drawing-setting="visibility.minutes.enabled"]').click();document.querySelector('.cw-drawing-cancel').click();
      const cancelled=chart.drawings.all().find(d=>d.id===box.id),afterCancel=await painted();
      const before=new Set(chart.drawings.all().map(d=>d.id));chart.drawings.clone(box.id);
      const clone=chart.drawings.all().find(d=>!before.has(d.id));
      proto.stroke=stroke;
      return {initial,docIn15,in5,in15,restoredIn15,in60,returned,whileEditing,whileRestoring,afterCancel,cancelled,clone,
        manualHidden:chart.drawings.all().find(d=>d.id===hidden.id).visible};
    `)
    assert.deepEqual(result.initial.props.visibility.minutes,{enabled:true,from:5,to:5})
    assert.equal(result.docIn15.visible,true)
    assert.ok(result.in5>0)
    assert.equal(result.in15,0)
    assert.equal(result.restoredIn15,0)
    assert.equal(result.in60,0)
    assert.ok(result.returned>0)
    assert.equal(result.whileEditing,0)
    assert.ok(result.whileRestoring>0,'Editing a rule must not permanently change the drawing visibility flag')
    assert.ok(result.afterCancel>0)
    assert.deepEqual(result.cancelled.props.visibility,result.initial.props.visibility)
    assert.deepEqual(result.clone.props.visibility,result.initial.props.visibility)
    assert.equal(result.manualHidden,false)
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('Fibonacci settings edit negative ratios, labels and anchors, and retain their scope through reset, cancel and reload', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,bars}=window.feedback;
      const {deserializeDrawing}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const {drawingVisibility,drawingVisibleOn}=await import('/src/modules/chartWorkspace/drawingVisibility.ts');
      const legacy={...drawingVisibility(),seconds:{enabled:true,from:1,to:59},minutes:{enabled:true,from:1,to:59}};delete legacy.version;
      const legacyVisible=drawingVisibleOn(legacy,'205'),scopedVisible=drawingVisibleOn({...legacy,minutes:{enabled:true,from:5,to:15}},'205');
      const version2={...drawingVisibility(),version:2,seconds:{enabled:true,from:1,to:59}},seconds={upgraded:drawingVisibility(version2),visible:drawingVisibleOn(version2,'299S'),explicit:drawingVisibleOn({...version2,version:3},'299S'),scoped:drawingVisibleOn({...version2,minutes:{enabled:true,from:5,to:15}},'299S')};
      const open=async id=>{chart.drawings.openSettings(id);document.querySelector('.vela-dpop button[data-tip="Settings"]').click();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));await Promise.all(document.querySelector('.cw-drawing-settings').parentElement.getAnimations({subtree:true}).map(a=>a.finished.catch(()=>{})))};
      const tab=name=>[...document.querySelectorAll('.cw-drawing-settings [role=tab]')].find(el=>el.textContent===name).click();
      const edit=(selector,value)=>{const input=document.querySelector(selector);input.focus();input.value=String(value);input.dispatchEvent(new Event('input',{bubbles:true}));input.blur()};
      const drawing=chart.drawings.add('fibretracement',{anchors:[{time:bars[240].time,price:125},{time:bars[260].time,price:130}]});
      const before=drawing.serialize(),initialCount=before.props.levels.length;await open(drawing.id);
      const tabs=[...document.querySelectorAll('.cw-drawing-settings [role=tab]')].map(el=>el.textContent);
      edit('[data-drawing-setting="levels.0.ratio"] input',-.25);
      document.querySelector('[data-drawing-level-add]').click();
      edit('[data-drawing-setting="levels.'+initialCount+'.ratio"] input',-.5);
      edit('[data-drawing-setting="levels.'+initialCount+'.label"] input','Support');
      tab('Coordinates');edit('[data-drawing-coordinate="0.price"] input',124);
      tab('Visibility');const min=document.querySelector('input[type=number][data-drawing-visibility="minutes.from"]'),max=document.querySelector('input[type=number][data-drawing-visibility="minutes.to"]');
      seconds.maximum=document.querySelector('input[data-drawing-visibility="seconds.to"]').max;
      min.value='5';min.dispatchEvent(new Event('change',{bubbles:true}));max.value='5';max.dispatchEvent(new Event('change',{bubbles:true}));
      document.querySelector('.cw-drawing-confirm').click();
      const saved=chart.drawings.all().find(d=>d.id===drawing.id),model=deserializeDrawing(saved);
      const proj={xOf:t=>t/300000,yOf:p=>1000-p,paneIdAtY:()=> 'price',pxToPoint:()=>({time:0,price:0}),width:1200,height:700};
      const extensionPrice=model.levelLines(proj).find(line=>line.ratio===-.5).price;
      await open(drawing.id);document.querySelector('.cw-drawing-template summary').click();document.querySelector('.cw-drawing-template-reset').click();
      const reset=chart.drawings.all().find(d=>d.id===drawing.id);document.querySelector('.cw-drawing-cancel').click();
      const cancelled=chart.drawings.all().find(d=>d.id===drawing.id);chart.drawings.fromJSON(chart.drawings.toJSON());
      await chart.setMarket({timeframe:'15',data:bars});await open(drawing.id);edit('[data-drawing-setting="levels.0.ratio"] input',-.75);document.querySelector('.cw-drawing-cancel').click();
      const afterHiddenEdit=chart.drawings.all().find(d=>d.id===drawing.id);await chart.setMarket({timeframe:'5',data:bars});
      const allIds=new Set(chart.drawings.all().map(d=>d.id));chart.drawings.clone(drawing.id);
      return {seconds,legacyVisible,scopedVisible,tabs,initialCount,extensionPrice,saved,reset,cancelled,afterHiddenEdit,clone:chart.drawings.all().find(d=>!allIds.has(d.id))};
    `)
    assert.deepEqual(result.tabs,['Style','Coordinates','Visibility'])
    assert.equal(result.extensionPrice,121)
    assert.equal(result.saved.props.levels[0].ratio,-.25)
    assert.equal(result.saved.props.levels.at(-1).ratio,-.5)
    assert.equal(result.saved.props.levels.at(-1).label,'Support')
    assert.equal(result.reset.props.levels.length,result.initialCount)
    assert.deepEqual(result.reset.anchors,result.saved.anchors,'Resetting style must preserve the edited coordinates')
    assert.equal(result.reset.props.visibility.minutes.to,1440)
    assert.equal(result.legacyVisible,true);assert.equal(result.scopedVisible,false)
    assert.equal(result.seconds.upgraded.version,3);assert.equal(result.seconds.upgraded.seconds.to,299);assert.equal(result.seconds.visible,true);assert.equal(result.seconds.explicit,false);assert.equal(result.seconds.scoped,false);assert.equal(result.seconds.maximum,'299')
    assert.deepEqual(result.cancelled,result.saved)
    assert.deepEqual(result.afterHiddenEdit,result.saved,'Opening settings on a scoped-out drawing must preserve its own visibility')
    assert.deepEqual(result.clone.props,result.saved.props)
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('position settings keep the quantity calculator and expose coordinates and visibility without persisting global locks', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,bars}=window.feedback;
      const {deserializeDrawing}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const {drawingDisplay}=await import('/src/modules/chartWorkspace/drawingDisplay.ts');
      const open=async id=>{chart.drawings.openSettings(id);document.querySelector('.vela-dpop button[data-tip="Settings"]').click();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));await Promise.all(document.querySelector('.cw-drawing-settings').parentElement.getAnimations({subtree:true}).map(a=>a.finished.catch(()=>{})))};
      const tab=name=>[...document.querySelectorAll('.cw-drawing-settings [role=tab]')].find(el=>el.textContent===name).click();
      const inputFor=label=>[...document.querySelectorAll('.cw-drawing-native-inputs .vela-field-row')].find(el=>el.querySelector('.vela-field-label')?.textContent===label).querySelector('input');
      const edit=(input,value)=>{input.focus();input.value=String(value);input.dispatchEvent(new Event('input',{bubbles:true}));input.blur()};
      const position=chart.drawings.add('longposition',{anchors:[{time:bars[240].time,price:125},{time:bars[260].time,price:121},{time:bars[260].time,price:133}]});
      await open(position.id);const tabs=[...document.querySelectorAll('.cw-drawing-settings [role=tab]')].map(el=>el.textContent);
      edit(inputFor('Account balance'),20000);edit(inputFor('Risk %'),2);const quantity=Number(inputFor('Position size').value);
      edit(inputFor('Position size'),50);const risk=Number(inputFor('Risk %').value);
      tab('Coordinates');edit(document.querySelector('[data-drawing-coordinate="1.price"] input'),120);
      tab('Inputs');const refreshedStop=Number(inputFor('Stop').value),refreshedQuantity=Number(inputFor('Position size').value);
      tab('Visibility');document.querySelector('input[data-drawing-setting="visibility.hours.enabled"]').click();document.querySelector('.cw-drawing-confirm').click();
      const saved=chart.drawings.all().find(d=>d.id===position.id);chart.drawings.fromJSON(chart.drawings.toJSON());
      const restored=deserializeDrawing(chart.drawings.all().find(d=>d.id===position.id));
      drawingDisplay(chart).apply({hidden:false,locked:true});await open(position.id);edit(inputFor('Account balance'),50000);
      drawingDisplay(chart).apply({hidden:false,locked:false});const afterCancel=chart.drawings.all().find(d=>d.id===position.id);
      return {tabs,quantity,risk,refreshedStop,refreshedQuantity,saved,restored:restored.serialize(),afterCancel};
    `)
    assert.deepEqual(result.tabs,['Inputs','Style','Text','Coordinates','Visibility'])
    assert.equal(result.quantity,100)
    assert.equal(result.risk,1)
    assert.equal(result.refreshedStop,120)
    assert.equal(result.refreshedQuantity,40)
    assert.equal(result.saved.props.visibility.hours.enabled,false)
    assert.deepEqual(result.restored,result.saved)
    assert.deepEqual(result.afterCancel,result.saved)
    assert.equal(result.afterCancel.locked,false)
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('drawing templates save and apply through the menu, preserve content, support removal and survive a page reload', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,bars}=window.feedback;
      const open=async id=>{chart.drawings.openSettings(id);document.querySelector('.vela-dpop button[data-tip="Settings"]').click();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));await Promise.all(document.querySelector('.cw-drawing-settings').parentElement.getAnimations({subtree:true}).map(a=>a.finished.catch(()=>{})))};
      const menu=async()=>{document.querySelector('.cw-drawing-template summary').click();await new Promise(r=>requestAnimationFrame(r))};
      const {default:i18n}=await import('/src/i18n/index.ts'); i18n.global.locale.value='en';
      const save=async name=>{await menu();document.querySelector('[data-drawing-template-save]').click();await Promise.resolve();document.querySelector('[data-drawing-template-name]').value=name;[...document.querySelectorAll('.cw-drawing-template-actions button')].find(el=>el.textContent==='Save').click();await new Promise(r=>requestAnimationFrame(r))};
      const source=chart.drawings.add('box',{anchors:[{time:bars[235].time,price:123},{time:bars[255].time,price:126}],style:{lineColor:'#123456',lineWidth:3,lineStyle:'dotted'},props:{midline:{enabled:true,color:'#345678',width:2,lineStyle:'solid'}}});
      chart.drawings.update(source.id,{text:{value:'Source label',size:'large',color:'#123456',hAlign:'center',vAlign:'center'}});
      const sourceDoc=chart.drawings.all().find(d=>d.id===source.id);await open(source.id);await save('Cancel');document.querySelector('.cw-drawing-confirm').click();
      const target=chart.drawings.add('box',{anchors:[{time:bars[260].time,price:124},{time:bars[280].time,price:130}],style:{lineColor:'#ff4455',lineWidth:1,lineStyle:'solid'}});
      chart.drawings.update(target.id,{text:{value:'Keep this label',size:'small',color:'#ff4455',hAlign:'center',vAlign:'center'}});
      const before=chart.drawings.all().find(d=>d.id===target.id);await open(target.id);await menu();
      const savedButton=document.querySelector('[data-drawing-template-apply]'),id=savedButton.dataset.drawingTemplateApply;
      savedButton.click();const applied=chart.drawings.all().find(d=>d.id===target.id);document.querySelector('.cw-drawing-cancel').click();
      const cancelled=chart.drawings.all().find(d=>d.id===target.id);await open(target.id);await menu();document.querySelector('[data-drawing-template-apply]').click();document.querySelector('.cw-drawing-confirm').click();
      await open(target.id);await save('Other');await menu();document.querySelector('[data-drawing-template-remove="'+id+'"]').click();
      const afterRemove=[...document.querySelectorAll('[data-drawing-template-apply]')].map(el=>el.textContent);
      document.querySelector('.cw-drawing-template summary').click();await new Promise(r=>requestAnimationFrame(r));
      await save('Cancel');await menu();
      const {localizeChart}=await import('/src/modules/chartWorkspace/localize.ts');const off=localizeChart(window.feedback.shell);off.refresh();
      const names=[...document.querySelectorAll('[data-drawing-template-apply]')].map(el=>el.textContent);off();
      const rect=document.querySelector('.cw-drawing-template-menu').getBoundingClientRect();
      const menuInside=rect.top>=0&&rect.bottom<=innerHeight&&rect.left>=0&&rect.right<=innerWidth;
      return {sourceDoc,before,applied,cancelled,afterRemove,names,menuInside};
    `)
    assert.deepEqual(result.applied.style,result.sourceDoc.style)
    assert.deepEqual(result.applied.props,result.sourceDoc.props)
    assert.deepEqual(result.applied.anchors,result.before.anchors)
    assert.equal(result.applied.text.value,'Keep this label')
    assert.equal(result.applied.text.size,'large')
    assert.deepEqual(result.cancelled,result.before)
    assert.deepEqual(result.afterRemove,['Other'])
    assert.deepEqual(result.names,['Other','Cancel'],'Template names are user content and must not be translated')
    assert.equal(result.menuInside,true)
    await p.evaluate("document.querySelector('.cw-drawing-template-menu button').focus()")
    await p.command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
    await p.command('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
    const escaped=await p.evaluate("return {dialog:!!document.querySelector('.cw-drawing-settings'),menu:!!document.querySelector('.cw-drawing-template-menu:popover-open')}")
    assert.deepEqual(escaped,{dialog:true,menu:false},'Escape closes the template menu before the drawing settings')
    await p.evaluate("document.querySelector('.cw-drawing-settings').focus()")
    await p.command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
    await p.command('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
    assert.equal(await p.evaluate("return !!document.querySelector('.cw-drawing-settings')"),false)
    await p.navigate(session.origin+'/__tests__/blank')
    const restored=await p.evaluate(`const {drawingTemplates}=await import('/src/modules/chartWorkspace/drawingTemplates.ts');return {boxes:drawingTemplates('box'),lines:drawingTemplates('trendline')};`)
    assert.deepEqual(restored.boxes.map(item=>item.name),['Other','Cancel'])
    assert.deepEqual(restored.lines,[])
    assert.ok(restored.boxes.every(item=>item.text.value===undefined),'Templates must not store the source drawing text')
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('one accepted settings edit is one undo step and cancel preserves prior undo and redo', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,bars}=window.feedback;
      const open=async id=>{chart.drawings.openSettings(id);document.querySelector('.vela-dpop button[data-tip="Settings"]').click();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));await Promise.all(document.querySelector('.cw-drawing-settings').parentElement.getAnimations({subtree:true}).map(a=>a.finished.catch(()=>{})))};
      const add=()=>chart.drawings.add('box',{anchors:[{time:bars[240].time,price:123},{time:bars[260].time,price:128}]});
      const noops=[];
      for(const close of ['.cw-drawing-cancel','.cw-drawing-confirm']){chart.drawings.fromJSON({version:1,drawings:[]});const a=add();await open(a.id);document.querySelector(close).click();chart.drawings.undo();noops.push(chart.drawings.all().length)}
      chart.drawings.fromJSON({version:1,drawings:[]});const a=add(),b=add();chart.drawings.undo();
      const before=chart.drawings.toJSON();await open(a.id);document.querySelector('[data-drawing-setting="midline.enabled"]').click();document.querySelector('.cw-drawing-cancel').click();
      const cancelled=chart.drawings.toJSON();chart.drawings.redo();const redoAfterCancel=chart.drawings.all().map(d=>d.id);
      const beforeAccepted=chart.drawings.toJSON();await open(a.id);document.querySelector('[data-drawing-setting="midline.enabled"]').click();
      [...document.querySelectorAll('.cw-drawing-settings [role=tab]')].find(el=>el.textContent==='Coordinates').click();
      const priceControl=document.querySelector('[data-drawing-coordinate="0.price"] input');priceControl.focus();priceControl.value='121';priceControl.blur();document.querySelector('.cw-drawing-confirm').click();
      const accepted=chart.drawings.toJSON();chart.drawings.undo();const undone=chart.drawings.toJSON();chart.drawings.redo();const redone=chart.drawings.toJSON();
      return {noops,before,cancelled,redoAfterCancel,ids:[a.id,b.id],beforeAccepted,accepted,undone,redone};
    `)
    assert.deepEqual(result.noops,[0,0])
    assert.deepEqual(result.cancelled,result.before)
    assert.deepEqual(result.redoAfterCancel,result.ids)
    assert.deepEqual(result.undone,result.beforeAccepted)
    assert.deepEqual(result.redone,result.accepted)
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('the workspace undo and redo buttons treat accepted settings as one action and ignore cancelled edits', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,bars}=window.feedback;
      const open=async id=>{chart.drawings.openSettings(id);document.querySelector('.vela-dpop button[data-tip="Settings"]').click();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));await Promise.all(document.querySelector('.cw-drawing-settings').parentElement.getAnimations({subtree:true}).map(a=>a.finished.catch(()=>{})))};
      const undo=()=>document.querySelector('.vela-widget-undo').click(),redo=()=>document.querySelector('.vela-widget-redo').click();
      const add=()=>chart.drawings.add('box',{anchors:[{time:bars[240].time,price:123},{time:bars[260].time,price:128}]});
      const a=add(),b=add();undo();const onlyA=chart.drawings.toJSON();
      await open(a.id);document.querySelector('[data-drawing-setting="midline.enabled"]').click();document.querySelector('.cw-drawing-cancel').click();
      const redoAvailable=!document.querySelector('.vela-widget-redo').disabled;redo();const both=chart.drawings.toJSON();
      await open(a.id);document.querySelector('[data-drawing-setting="midline.enabled"]').click();
      [...document.querySelectorAll('.cw-drawing-settings [role=tab]')].find(el=>el.textContent==='Coordinates').click();
      const priceControl=document.querySelector('[data-drawing-coordinate="0.price"] input');priceControl.focus();priceControl.value='121';priceControl.blur();document.querySelector('.cw-drawing-confirm').click();
      const edited=chart.drawings.toJSON();undo();const step1=chart.drawings.toJSON();undo();const step2=chart.drawings.toJSON();undo();const step3=chart.drawings.all().length;
      const emptyUndo=document.querySelector('.vela-widget-undo').disabled;redo();redo();redo();const redone=chart.drawings.toJSON();
      return {redoAvailable,onlyA,both,edited,step1,step2,step3,emptyUndo,redone};
    `)
    assert.equal(result.redoAvailable,true)
    assert.deepEqual(result.step1,result.both)
    assert.deepEqual(result.step2,result.onlyA)
    assert.equal(result.step3,0)
    assert.equal(result.emptyUndo,true)
    assert.deepEqual(result.redone,result.edited)
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('drawing toolbar exposes the seven reference groups and arms tools through their real menus', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,shell}=window.feedback;
      const groups=['Trend tools','Gann and Fibonacci tools','Patterns','Forecasting and measurement tools','Geometric shapes','Annotation tools','Icons'];
      const checks=[];
      for(const name of groups){
        const arrow=[...shell.querySelectorAll('.vela-dtb-arrow')].find(el=>el.getAttribute('aria-label')===name+' — more');
        if(!arrow){checks.push({name,missing:true});continue}arrow.click();
        const menu=shell.querySelector('.vela-dtb-flyout');
        const items=[...menu.querySelectorAll('.vela-dtb-item')];
        const labels=items.map(el=>el.textContent);
        items[0].click();checks.push({name,labels,active:chart.drawings.getTool()});chart.drawings.setTool(null);
      }
      return checks;
    `)
    assert.deepEqual(result.map(item=>item.active), ['trendline','fibretracement','xabcd','longposition','freehand','text','iconstamp'])
    assert.equal(result.reduce((count,item)=>count+item.labels.length,0),66)
    for(const name of ['Long Position','Short Position','Price Range','Date Range']) assert.ok(result[3].labels.some(label=>label.includes(name)), name)
    assert.ok(result[0].labels.some(label=>label.includes('Parallel Channel')))
    assert.ok(result[3].labels.some(label=>label.includes('Fixed Range Volume Profile')))
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('separate range and position tools place through the chart and retain their behavior after reload', browser, async () => {
  const p = await page()
  try {
    const positions = await p.evaluate(`
      const {workspace}=window.feedback;
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const rect=WorkspaceRenderer.forHost(workspace.active.host).cursorSurface.canvas.getBoundingClientRect();
      return {a:{x:rect.left+240,y:rect.top+220},b:{x:rect.left+390,y:rect.top+330}};
    `)
    for (const type of ['pricerange','daterange','longposition','shortposition']) {
      await p.evaluate('window.feedback.chart.drawings.setTool(input)',type)
      await p.mouse('mouseMoved',positions.a.x,positions.a.y)
      await p.mouse('mousePressed',positions.a.x,positions.a.y,1)
      await p.mouse('mouseReleased',positions.a.x,positions.a.y)
      await p.mouse('mouseMoved',positions.b.x,positions.b.y)
      await p.mouse('mousePressed',positions.b.x,positions.b.y,1)
      await p.mouse('mouseReleased',positions.b.x,positions.b.y)
    }
    const result=await p.evaluate(`
      const {chart}=window.feedback;
      const {deserializeDrawing}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const before=chart.drawings.toJSON();chart.drawings.fromJSON(before);
      const proj={barsBetween:()=>12};
      const tools=chart.drawings.all().map(doc=>{const d=deserializeDrawing(doc);return {type:doc.type,direction:d.direction,labels:d.measureLabel?.(proj),anchors:doc.anchors.length,midline:doc.props.midline}});
      const long=chart.drawings.all().find(d=>d.type==='longposition'),copy=deserializeDrawing(long);copy.applySettings({direction:'short'});chart.drawings.update(long.id,{anchors:copy.anchors});
      const saved=chart.drawings.toJSON();chart.drawings.fromJSON(saved);
      return {tools,active:chart.drawings.getTool(),changedDirection:deserializeDrawing(chart.drawings.all().find(d=>d.id===long.id)).direction};
    `)
    assert.deepEqual(result.tools.map(d=>d.type),['pricerange','daterange','longposition','shortposition'])
    assert.equal(result.tools[0].labels.length,1)
    assert.ok(result.tools[0].labels[0].includes('%'))
    assert.equal(result.tools[1].labels.length,1)
    assert.ok(result.tools[1].labels[0].includes('bars'))
    assert.equal(result.tools[2].direction,'long')
    assert.equal(result.tools[3].direction,'short')
    assert.equal(result.tools[2].anchors,3)
    assert.equal(result.tools[3].anchors,3)
    assert.equal(result.active,null)
    assert.equal(result.changedDirection,'short')
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('global drawing toolbar switches preserve individual locks and visibility, and remove skips locked drawings', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,bars}=window.feedback;
      const {drawingDisplay}=await import('/src/modules/chartWorkspace/drawingDisplay.ts');
      const anchors=[{time:bars[230].time,price:122},{time:bars[260].time,price:126}];
      const a=chart.drawings.add('box',{anchors,style:{lineColor:'#123abc',lineWidth:2,lineStyle:'solid'}});
      const b=chart.drawings.add('box',{anchors:anchors.map(p=>({...p,price:p.price-4})),locked:true,visible:false});
      chart.drawings.lock(b.id,true).show(b.id,false);
      const before=chart.drawings.toJSON();
      const proto=CanvasRenderingContext2D.prototype,stroke=proto.stroke,strokeRect=proto.strokeRect;let painted=0;
      proto.stroke=function(...args){if(this.strokeStyle==='#123abc')painted++;return stroke.apply(this,args)};
      proto.strokeRect=function(...args){if(this.strokeStyle==='#123abc')painted++;return strokeRect.apply(this,args)};
      chart.renderer.applyConfig({});await new Promise(r=>setTimeout(r,60));const visiblePaint=painted;
      document.querySelector('[data-cw-drawing-action="hide"]').click();painted=0;
      chart.renderer.applyConfig({});await new Promise(r=>setTimeout(r,60));const hiddenPaint=painted;
      const hidden=drawingDisplay(chart).hidden,hiddenDocs=chart.drawings.toJSON();
      document.querySelector('[data-cw-drawing-action="hide"]').click();painted=0;
      chart.renderer.applyConfig({});await new Promise(r=>setTimeout(r,60));const restoredPaint=painted;
      document.querySelector('[data-cw-drawing-action="lock"]').click();const locked=drawingDisplay(chart).locked;
      const lockDocs=chart.drawings.toJSON();document.querySelector('[data-cw-drawing-action="lock"]').click();
      document.querySelector('[data-cw-drawing-action="remove"]').click();
      [...document.querySelectorAll('.cw-drawing-utility-menu button')].find(el=>el.firstElementChild.textContent==='Remove drawings').click();
      const remaining=chart.drawings.all().map(d=>d.id);chart.drawings.undo();
      const undone=chart.drawings.toJSON();
      document.querySelector('[data-cw-drawing-action="remove"]').click();document.querySelector('.cw-drawing-utility-menu input[type=checkbox]').click();
      [...document.querySelectorAll('.cw-drawing-utility-menu button')].find(el=>el.firstElementChild.textContent==='Remove drawings').click();
      const removedLocked=chart.drawings.all().length;chart.drawings.undo();
      proto.stroke=stroke;proto.strokeRect=strokeRect;
      return {before,hiddenDocs,lockDocs,undone,remaining,lockedId:b.id,hidden,locked,removedLocked,visiblePaint,hiddenPaint,restoredPaint};
    `)
    assert.equal(result.hidden, true); assert.equal(result.locked, true)
    assert.deepEqual(result.hiddenDocs, result.before)
    assert.deepEqual(result.lockDocs, result.before)
    assert.deepEqual(result.undone, result.before)
    assert.deepEqual(result.remaining, [result.lockedId])
    assert.equal(result.removedLocked, 0)
    assert.ok(result.visiblePaint > 0)
    assert.equal(result.hiddenPaint, 0)
    assert.ok(result.restoredPaint > 0)
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('hiding all indicators keeps manual visibility and timeframe rules, including across a saved layout', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,workspace,bars}=window.feedback;
      const {INDICATOR_VISIBILITY_KEY:KEY,workspaceIndicatorsHidden}=await import('/src/modules/chartWorkspace/indicatorVisibility.ts');
      const a=chart.addNativeIndicator('sma'),b=chart.addNativeIndicator('ema');await new Promise(r=>setTimeout(r,40));
      a.setInput(KEY,JSON.stringify({periods:['5'],visible:true}));b.setVisible(false);
      const choose=label=>{document.querySelector('[aria-label="Hide options"]').click();[...document.querySelectorAll('.cw-drawing-utility-menu button')].find(el=>el.textContent===label).click()};
      choose('Hide all');const hidden=!a.visible&&!b.visible&&workspaceIndicatorsHidden(chart);
      const state=workspace.getState();await workspace.applyState(state);await new Promise(r=>setTimeout(r,60));
      const restoredHidden=workspaceIndicatorsHidden(chart)&&chart.indicators().every(h=>!h.visible);
      await chart.setMarket({timeframe:'15',data:bars});choose('Hide all');document.querySelector('[data-cw-drawing-action="hide"]').click();
      const in15=chart.indicators().map(h=>({type:h.nativeType,visible:h.visible}));
      await chart.setMarket({timeframe:'5',data:bars});const in5=chart.indicators().map(h=>({type:h.nativeType,visible:h.visible}));
      return {hidden,restoredHidden,in15,in5};
    `)
    assert.equal(result.hidden, true)
    assert.equal(result.restoredHidden, true)
    assert.equal(result.in15.find(item=>item.type==='sma').visible, false)
    assert.equal(result.in15.find(item=>item.type==='ema').visible, false)
    assert.equal(result.in5.find(item=>item.type==='sma').visible, true)
    assert.equal(result.in5.find(item=>item.type==='ema').visible, false)
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('zoom tool frames the dragged chart area and returns to the cursor', browser, async () => {
  const p = await page()
  try {
    const points = await p.evaluate(`
      const {chart,workspace}=window.feedback;
      const {WorkspaceRenderer,chartTheme}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const {drawingDisplay}=await import('/src/modules/chartWorkspace/drawingDisplay.ts');
      document.querySelector('[data-cw-drawing-action="zoom"]').click();
      workspace.setTheme(chartTheme('dark'));
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const canvas=WorkspaceRenderer.forHost(workspace.active.host).cursorSurface.canvas,rect=canvas.getBoundingClientRect();
      const a={x:rect.left+180,y:rect.top+180},b={x:rect.left+500,y:rect.top+400};
      const display=drawingDisplay(chart);const first=display.pointAt(a.x,a.y),last=display.pointAt(b.x,b.y);
      return {a,b,first,last,hitTag:document.elementFromPoint(a.x,a.y)?.tagName,surfaceContains:canvas.parentElement.contains(document.elementFromPoint(a.x,a.y)),ownerContains:workspace.active.host.contains(document.elementFromPoint(a.x,a.y)),armed:document.querySelector('[data-cw-drawing-action="zoom"]').getAttribute('aria-pressed')};
    `)
    assert.ok(points.first && points.last)
    assert.equal(points.armed, 'true', 'A native toolbar redraw must preserve the selected zoom tool')
    await p.mouse('mousePressed', points.a.x, points.a.y, 1)
    await p.command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: points.b.x, y: points.b.y, button: 'left', buttons: 1 })
    await p.mouse('mouseReleased', points.b.x, points.b.y)
    const result = await p.evaluate(`
      await new Promise(r=>setTimeout(r,60));const {chart,workspace}=window.feedback;
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      return {range:WorkspaceRenderer.forHost(workspace.active.host).viewportRange(),price:WorkspaceRenderer.forHost(workspace.active.host).priceScaleRange(),
        active:document.querySelector('[data-cw-drawing-action="zoom"]').getAttribute('aria-pressed'),box:!!document.querySelector('.cw-chart-zoom-rect')};
    `)
    assert.ok(Math.abs(result.range.from - Math.min(points.first.time, points.last.time)) < 2, JSON.stringify({points,result}))
    assert.ok(Math.abs(result.range.to - Math.max(points.first.time, points.last.time)) < 2)
    assert.deepEqual(result.price, { min: Math.min(points.first.price, points.last.price), max: Math.max(points.first.price, points.last.price) })
    assert.equal(result.active, 'false'); assert.equal(result.box, false)
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('indicator period visibility saves per instance, follows timeframe changes, and cancels/reset atomically', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {chart,workspace,bars}=window.feedback;
      const {INDICATOR_VISIBILITY_KEY:KEY}=await import('/src/modules/chartWorkspace/indicatorVisibility.ts');
      const a=chart.addNativeIndicator('sma'),b=chart.addNativeIndicator('ema');await new Promise(r=>setTimeout(r,80));
      a.setInput(KEY,JSON.stringify({periods:['5','7'],visible:true}));
      await chart.setMarket({timeframe:'15',data:bars});const hidden=!a.visible&&b.visible;
      const state=workspace.getState(),saved=state.charts[0].indicators;
      await chart.setMarket({timeframe:'5',data:bars});const returned=a.visible;
      a.setVisible(false);await chart.setMarket({timeframe:'15',data:bars});await chart.setMarket({timeframe:'5',data:bars});const manualHidden=!a.visible;
      a.setVisible(true);chart.renderer.openIndicatorSettings(a.id);await new Promise(r=>setTimeout(r,50));
      const tab=[...document.querySelectorAll('.vela-ind-tab')].find(el=>el.textContent==='周期可见性'||el.textContent==='Visibility');tab?.click();
      const period=document.querySelector('input[data-visibility-period="15"]');period?.click();
      const customChecked=document.querySelector('input[data-visibility-period="7"]')?.checked;
      const edited=JSON.parse(a.inputValues()[KEY]).periods;
      const cancel=[...document.querySelectorAll('button')].find(el=>el.textContent==='Cancel'||el.textContent==='取消');cancel?.click();
      const cancelled=JSON.parse(a.inputValues()[KEY]).periods;
      chart.renderer.openIndicatorSettings(a.id);await new Promise(r=>setTimeout(r,40));
      const reset=[...document.querySelectorAll('button')].find(el=>el.textContent==='Reset defaults'||el.textContent==='恢复默认');reset?.click();
      const resetRule=JSON.parse(a.inputValues()[KEY]);const ok=[...document.querySelectorAll('button')].find(el=>el.textContent==='Ok'||el.textContent==='确定');ok?.click();
      workspace.applyState(state);await new Promise(r=>setTimeout(r,350));
      const restored=chart.indicators().find(h=>h.nativeType==='sma');
      return {customChecked,hidden,returned,manualHidden,edited,cancelled,resetRule,saved,restoredRaw:restored?.inputValues()[KEY],restoredVisible:restored?.visible,timeframe:chart.market.timeframe,tab:!!tab};
    `)
    assert.equal(result.hidden, true)
    assert.equal(result.returned, true)
    assert.equal(result.manualHidden, true)
    assert.equal(result.tab, true, JSON.stringify(result))
    assert.equal(result.customChecked,true)
    assert.deepEqual(result.edited, ['5', '15','7'])
    assert.deepEqual(result.cancelled, ['5','7'])
    assert.equal(result.resetRule.periods, null)
    assert.ok(result.saved.natives.some(entry => typeof entry === 'object' && entry.inputs?.__opentrading_visibility))
    assert.deepEqual(JSON.parse(result.restoredRaw).periods, ['5','7'], JSON.stringify(result))
    assert.equal(result.restoredVisible, false)
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('fixed profile uses fine bars for the anchored interval, preserves it while panning and persists its settings', browser, async () => {
  const p = await page()
  const requests = []
  const start = Date.UTC(2026, 10, 2)
  const minutes = Array.from({ length: 1500 }, (_, i) => ({ time: start + i * 60000, open: 100 + i / 50, close: 100.5 + i / 50, low: 99 + i / 50, high: 101 + i / 50, volume: 10, closeTime: start + (i + 1) * 60000, closed: true }))
  session.respond('/api/v1/chart-workspace/bars', req => {
    const query = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams); requests.push(query)
    return { bars: minutes.filter(bar => bar.time >= +query.start && bar.time < +query.end).slice(0, +query.limit) }
  })
  try {
    const result = await p.evaluate(`
      const {chart,bars}=window.feedback;
      const {WorkspaceRenderer}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const {deserializeDrawing}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const renderer=WorkspaceRenderer.forHost(window.feedback.workspace.active.host),push=renderer.setNativeData.bind(renderer);let reader;
      renderer.setNativeData=(key,data)=>{if(key==='opentrading.fixed-profiles')reader=data;push(key,data)};renderer.bindChartFeatures(chart);
      const proto=CanvasRenderingContext2D.prototype,fillText=proto.fillText,fillRect=proto.fillRect,texts=[];let histogram=0,colors=new Set();
      proto.fillText=function(text,...args){texts.push(String(text));return fillText.call(this,text,...args)};
      proto.fillRect=function(...args){if(colors.has(this.fillStyle))histogram++;return fillRect.apply(this,args)};
      chart.drawings.setTool('fixedrangevp');await new Promise(r=>setTimeout(r,30));chart.drawings.setTool(null);
      const drawing=chart.drawings.add('fixedrangevp',{anchors:[{time:bars[240].time,price:125},{time:bars[260].time,price:125}]});
      const cfg=deserializeDrawing(drawing.serialize()).frvp,normalize=document.createElement('canvas').getContext('2d');
      colors=new Set([cfg.upColor,cfg.downColor,cfg.vaUpColor,cfg.vaDownColor].map(color=>{normalize.fillStyle=color;return normalize.fillStyle}));
      await new Promise(r=>setTimeout(r,600));
      const sampled=reader.read(drawing.id,bars[240].time,bars[260].time,[]);
      chart.drawings.openSettings(drawing.id);document.querySelector('.vela-dpop button[data-tip="Settings"]').click();
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      await Promise.all(document.querySelector('.cw-drawing-settings').parentElement.getAnimations({subtree:true}).map(a=>a.finished.catch(()=>{})));
      const tabs=[...document.querySelectorAll('.cw-drawing-settings [role=tab]')].map(el=>el.textContent);
      const rows=document.querySelector('[data-drawing-setting="frvp.rows"] input');rows.focus();rows.value='80';rows.blur();
      document.querySelector('.cw-drawing-confirm').click();
      const saved=chart.drawings.toJSON();chart.setVisibleRange({from:bars[20].time,to:bars[80].time});await new Promise(r=>setTimeout(r,100));
      const restored=chart.drawings.all().find(d=>d.id===drawing.id);chart.drawings.fromJSON(saved);
      proto.fillText=fillText;proto.fillRect=fillRect;
      return {anchors:restored.anchors,rows:restored.props.rows,saved: saved.drawings[0],count:chart.drawings.all().length,sampleCount:sampled.length,volume:sampled.reduce((sum,b)=>sum+b.volume,0),texts,histogram,tabs};
    `)
    assert.equal(result.count, 1)
    assert.deepEqual(result.anchors, result.saved.anchors)
    assert.equal(result.rows, 80)
    assert.equal(result.sampleCount, 105)
    assert.equal(result.volume, 1050)
    assert.deepEqual(result.tabs,['Inputs','Style','Coordinates','Visibility'])
    assert.ok(result.texts.some(text=>/起始 K 线|starting bar/.test(text)))
    assert.ok(result.texts.some(text=>/加载成交量分布|Loading volume profile/.test(text)))
    assert.ok(result.histogram>0,'The actual canvas must paint the volume histogram after loading')
    assert.ok(requests.some(query => query.timeframe === '1m'))
    assert.ok(requests.every(query => +query.start >= start + 240 * 300000 && +query.end <= start + 261 * 300000))
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('Pine scope survives suspension, hidden parameter edits and source updates', browser, async t => {
  const p = await page()
  await p.command('Runtime.enable')
  p.on('Runtime.consoleAPICalled', message => t.diagnostic(message.args.map(arg => arg.value ?? arg.description ?? '').join(' ')))
  p.on('Page.frameNavigated', message => t.diagnostic('Navigation: ' + message.frame.url))
  try {
    const result = await p.evaluate(`
      const {chart,bars,workspace}=window.feedback;
      const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts');
      const {INDICATOR_VISIBILITY_KEY:KEY}=await import('/src/modules/chartWorkspace/indicatorVisibility.ts');
      const wait=async check=>{const end=Date.now()+10000;while(!check()){if(Date.now()>end)throw Error('Pine did not settle');await new Promise(r=>setTimeout(r,25))}};
      chart.registerEngine('pine',new OpenTradingPineEngine());
      console.log('Scope test: engine registered');
      const source=['//@version=6','indicator("Scoped Pine",overlay=true)','length=input.int(3,"Length")','plot(ta.sma(close,length))'].join(String.fromCharCode(10));
      const handle=chart.addIndicator(source,{language:'pine'});await wait(()=>handle.inputs.length>0);
      console.log('Scope test: script prepared');
      handle.setInput(KEY,JSON.stringify({periods:['5'],visible:true}));
      await chart.setMarket({timeframe:'15',data:bars});const hidden=!handle.visible;
      console.log('Scope test: suspended');
      handle.setInput('length',6);const length=handle.inputValues().length;
      const updated=['//@version=6','indicator("Scoped Pine Updated",overlay=true)','bgcolor(close>open?color.new(color.green,85):na)'].join(String.fromCharCode(10));handle.updateCode(updated);await wait(()=>handle.source===updated);
      console.log('Scope test: source updated');
      const scopeAfterUpdate=JSON.parse(handle.inputValues()[KEY]);
      await chart.setMarket({timeframe:'5',data:bars});await new Promise(r=>setTimeout(r,150));
      chart.renderer.openIndicatorSettings(handle.id);await new Promise(r=>setTimeout(r,50));const parameterlessSettings=!!document.querySelector('.cw-period-visibility');
      const entry=workspace.getState().charts[0].ext?.['opentrading.pine']?.find(item=>item.id===handle.id);
      return {hidden,length,scopeAfterUpdate,returned:handle.visible,saved:entry?.inputs?.[KEY],parameterlessSettings};
    `)
    assert.equal(result.hidden, true)
    assert.equal(result.length, 6)
    assert.deepEqual(result.scopeAfterUpdate.periods, ['5'])
    assert.equal(result.returned, true)
    assert.equal(result.parameterlessSettings, true)
    assert.deepEqual(JSON.parse(result.saved).periods, ['5'])
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})

test('drawing template names respect IME, localize controls and reject duplicates without replacing data', browser, async () => {
  const p = await page()
  try {
    const result = await p.evaluate(`
      const {default:i18n}=await import('/src/i18n/index.ts'); i18n.global.locale.value='zh-CN';
      const {drawingTemplates}=await import('/src/modules/chartWorkspace/drawingTemplates.ts');
      const {chart,bars}=window.feedback;
      const source=chart.drawings.add('box',{anchors:[{time:bars[235].time,price:123},{time:bars[255].time,price:126}],
        style:{lineColor:'#123456',lineWidth:3,lineStyle:'dotted'}});
      const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      chart.drawings.openSettings(source.id);
      document.querySelector('.vela-dpop button[data-tip="Settings"]').click();await frame();
      const edit=async()=>{
        document.querySelector('.cw-drawing-template summary').click();await frame();
        document.querySelector('[data-drawing-template-save]').click();await frame();
        return document.querySelector('[data-drawing-template-name]');
      };
      let nameField=await edit();
      const labels=[nameField.placeholder, ...[...document.querySelectorAll('.cw-drawing-template-actions button')].map(x=>x.textContent)];
      const enter=(flags={})=>nameField.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true,...flags}));
      nameField.value='mo';nameField.dispatchEvent(new CompositionEvent('compositionstart'));enter();
      nameField.value='模';enter({isComposing:true});nameField.dispatchEvent(new CompositionEvent('compositionend'));
      enter({keyCode:229});const before=drawingTemplates('box').length;
      nameField.value='模板';enter();await frame();
      const saved=drawingTemplates('box')[0];
      nameField=await edit();nameField.value=' 模板 ';enter();enter();
      const errors=[...document.querySelectorAll('.cw-drawing-template [role=alert]')].map(x=>x.textContent);
      nameField.value='放弃';document.querySelector('.cw-drawing-template-actions button').click();
      const reset=document.querySelector('.cw-drawing-template-reset').textContent;
      return {labels, before, errors, reset, saved, current:drawingTemplates('box')};
    `)
    assert.deepEqual(result.labels,['模板名称','取消','保存'])
    assert.equal(result.before,0)
    assert.equal(result.saved.name,'模板')
    assert.deepEqual(result.errors,['已有同名模板，请换个名称'])
    assert.equal(result.reset,'重置设置')
    assert.deepEqual(result.current,[result.saved])
  } finally { await p.evaluate('window.feedback?.cleanup()').catch(() => {}); await p.close().catch(() => {}) }
})
