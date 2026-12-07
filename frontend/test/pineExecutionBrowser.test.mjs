import assert from 'node:assert/strict'
import test from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

test('one New action saves the code declaration and the real tester follows changes between indicator and strategy', {
  timeout:45_000,skip:!process.env.OPENTRADING_TEST_BROWSER,
},async t=>{
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:30_000})
  t.after(async()=>{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()})
  assert.deepEqual(await mountWorkspace(page,{persistDocuments:true}),[])
  const result=await page.evaluate(`
    const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
    const {cw}=await import('/src/modules/chartWorkspace/locale.ts');
    setup.bottomTab='editor';await settle();
    const buttons=[...document.querySelectorAll('.cw-editor-tools button')].filter(button=>button.textContent.startsWith('新建'));
    const labels=buttons.map(button=>button.textContent);buttons[0].click();await settle();
    const saving=setup.saveScript(false);await waitFor(()=>document.querySelector('.name-prompt input'));
    const field=document.querySelector('.name-prompt input');field.value='Declaration test';field.dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('.name-prompt').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
    const first=await saving;const savedIndicator=await chartApi.document('scripts',first.id);
    setup.bottomTab='tester';
    const runButton=()=>document.querySelector('.tester-controls button');
    const summary=()=>document.querySelector('.effective-config summary')?.textContent??'';
    await waitFor(()=>runButton()?.disabled&&summary().includes(cw('indicatorNoBacktest')));
    const indicatorDisabled=runButton().disabled;
    setup.source=['//@version=6','// indicator("Comment only")','strategy("Automatic strategy",overlay=true)',
      'if bar_index == 0','    strategy.entry("L",strategy.long)'].join(String.fromCharCode(10));
    const second=await setup.saveScript(false);const savedStrategy=await chartApi.document('scripts',second.id);
    await waitFor(()=>runButton()&&!runButton().disabled&&summary().includes(cw('strategy')));
    const strategyEnabled=!runButton().disabled;
    setup.source=['//@version=6','indicator("Automatic indicator",overlay=true)','plot(close)'].join(String.fromCharCode(10));
    const third=await setup.saveScript(false);const savedBack=await chartApi.document('scripts',third.id);
    await waitFor(()=>runButton()?.disabled&&summary().includes(cw('indicatorNoBacktest')));
    return {labels,kinds:[savedIndicator.data.kind,savedStrategy.data.kind,savedBack.data.kind],
      sameDocument:first.id===second.id&&second.id===third.id,indicatorDisabled,strategyEnabled,changedBackDisabled:runButton().disabled,errors};
  `)
  assert.deepEqual(result.labels,['新建']);assert.deepEqual(result.kinds,['indicator','strategy','indicator'])
  assert.equal(result.sameDocument,true);assert.equal(result.indicatorDisabled,true);assert.equal(result.strategyEnabled,true)
  assert.equal(result.changedBackDisabled,true);assert.deepEqual(result.errors,[])
})

test('editor edits update real Pine plots in place, retain restored script bindings and recover after failure', {
  timeout: 60_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async t => {
  const browser=await browserSession(),page=await browser.page(await browser.context(),{evaluateTimeout:40_000})
  t.after(async()=>{await page.evaluate('app?.unmount()').catch(()=>{});await page.close();await browser.close()})
  await page.command('Runtime.enable')
  page.on('Runtime.consoleAPICalled',event=>{if(['error','warning'].includes(event.type))t.diagnostic(event.args.map(arg=>arg.value??arg.description??'').join(' '))})
  assert.deepEqual(await mountWorkspace(page),[])
  const result=await page.evaluate(`
    const {chartApi}=await import('/src/modules/chartWorkspace/api.ts');
    const {findScriptIndicators,markScript}=await import('/src/modules/chartWorkspace/persistence.ts');
    const {chartCsv}=await import('/src/modules/chartWorkspace/chartExport.ts');
    const source=extra=>['//@version=6','indicator("Editor update",overlay=false)','length=input.int(3,"Length")',
      'plot(close+length+'+extra+',"Value")'].join(String.fromCharCode(10));
    const document=await chartApi.save('scripts','editor-update',{name:'Editor update',data:{source:source(0),language:'pine'},expected_version:0});
    setup.scripts=[document];setup.scriptId=document.id;await setup.openScript();
    const chart=workspace.active.chart,runs=new Map();chart.on('script:run',run=>runs.set(run.id,run));
    const handles=()=>findScriptIndicators(chart,document.id);
    const edit=async code=>{setup.source=code;await setup.addPine();await settle();return !setup.execution.pineError.value};
    const value=()=>{
      const rows=chartCsv(workspace.active).trim().split(String.fromCharCode(10)).map(line=>line.trim().split(','));
      const column=rows[0].findIndex(name=>name.includes('Value'));
      return Number(rows.at(-1)[column]);
    };
    if(!await edit(source(0)))throw Error('Initial script failed: '+errors.join(';'));
    let handle=handles()[0];const id=handle.id;
    handle.setInput('length',7);await waitFor(()=>runs.get(id)?.plots.Value===108);await settle();
    const pane=chart.panes.list().find(p=>p.indicators.some(i=>i.id===id)).id;
    if(!await edit(source(10)))throw Error('Code update failed: '+errors.join(';'));
    const updated={count:handles().length,same:handles()[0]===handle,id:handles()[0].id,value:value(),length:handle.inputValues().length,
      pane:chart.panes.list().find(p=>p.indicators.some(i=>i.id===id)).id,status:setup.execution.scriptRunning.value};
    await setup.addPine();const repeated={count:handles().length,id:handles()[0].id};
    const {statePersistenceHandlers}=await import('/test/helpers/pinePage.ts');
    const persistence=statePersistenceHandlers('cell').find(handler=>handler.key==='opentrading.pine');
    const snapshot=persistence.serialize({chart});handle.remove();
    persistence.restore(snapshot,{chart,addIndicator:entry=>workspace.context().addIndicator(entry)});
    await waitFor(()=>handles().length===1&&handles()[0].inputs.length>0);
    await settle();handle=handles()[0];
    if(!await edit(source(20)))throw Error('Restored code update failed: '+errors.join(';'));
    const restored={count:handles().length,id:handles()[0].id,value:value()};
    handle.setVisible(false);
    if(!await edit(source(30)))throw Error('Hidden update failed: '+errors.join(';'));
    const hidden={count:handles().length,visible:handle.visible,source:handle.source};
    handle.setVisible(true);await waitFor(()=>runs.get(id)?.plots.Value===138);await settle();
    const failures=[];
    for(const broken of [source(30).replace('close+length+30','close+)'),source(30)+'\\n'+ 'runtime.error("update runtime failure")']){
      const success=await edit(broken);
      failures.push({success,count:handles().length,id:handles()[0].id,retained:handle.source===source(30),value:value(),error:setup.execution.pineError.value?.message});
    }
    const other={...document,id:'different-document',data:{source:source(1)}};
    await setup.execution.addSavedScript(other);
    const otherHandle=findScriptIndicators(chart,other.id)[0];
    const legacy=chart.addIndicator(source(30),{id:'old-duplicate',language:'pine',inputs:handle.inputValues()});
    await new Promise((resolve,reject)=>{legacy.on('ready',resolve);legacy.on('error',({error})=>reject(error))});
    markScript(chart,legacy.id,document.id,1);
    if(!await edit(source(40)))throw Error('Duplicate cleanup failed: '+errors.join(';'));
    const cleaned={count:handles().length,total:chart.indicators().filter(h=>h.source).length,id:handles()[0].id,
      otherUnchanged:chart.indicators().includes(otherHandle)&&otherHandle.source===other.data.source};
    const saved=setup.chart.snapshot().charts[0].ext['opentrading.pine'].filter(item=>item.scriptId===document.id);
    return {id,pane,updated,repeated,restored,hidden:{...hidden,correctSource:hidden.source===source(30)},failures,cleaned,
      saved:saved.map(item=>({id:item.id,version:item.version,correctSource:item.script===source(40)})),version:setup.selectedScript.version};
  `)
  assert.equal(result.updated.count,1);assert.equal(result.updated.same,true);assert.equal(result.updated.id,result.id)
  assert.equal(result.updated.value,118);assert.equal(result.updated.length,7);assert.equal(result.updated.pane,result.pane)
  assert.match(result.updated.status,/已更新/)
  assert.deepEqual(result.repeated,{count:1,id:result.id})
  assert.deepEqual(result.restored,{count:1,id:result.id,value:128})
  assert.equal(result.hidden.count,1);assert.equal(result.hidden.visible,false);assert.equal(result.hidden.correctSource,true)
  for(const failure of result.failures){assert.equal(failure.success,false);assert.equal(failure.count,1);assert.equal(failure.id,result.id);assert.equal(failure.retained,true);assert.equal(failure.value,138);assert.ok(failure.error)}
  assert.deepEqual(result.cleaned,{count:1,total:2,id:'old-duplicate',otherUnchanged:true})
  assert.deepEqual(result.saved,[{id:'old-duplicate',version:result.version,correctSource:true}])
})
