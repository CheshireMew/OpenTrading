import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'
let session
after(async()=>{await session?.close()})
const browser={timeout:45000,skip:!process.env.OPENTRADING_TEST_BROWSER}

test('real Pine editor completes native and library functions, shows parameters, and clears repaired diagnostics',browser,async()=>{
  session??=await browserSession({publicSite:false})
  const page=await session.page(await session.context())
  try{
    const result=await page.evaluate(`
      const {createApp,h,ref,nextTick}=await import('/test/helpers/vuePage.ts');
      const {monaco}=await import('/test/helpers/pineEditorPage.ts');
      const PineEditor=(await import('/src/components/chartWorkspace/PineEditor.vue')).default;
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      const waitFor=async predicate=>{const deadline=performance.now()+10000;while(!predicate()){if(performance.now()>deadline)throw Error('Pine editor did not settle: '+document.body.textContent.slice(-1200));await new Promise(resolve=>setTimeout(resolve,20))}};
      const source=ref('//@version=6\\nindicator("Editor")\\nx=ta.'),scripts=[{id:'stats',version:1,name:'Stats',updated_at:1,data:{library_id:'Demo/Stats/1',source:'//@version=6\\nlibrary("Stats")\\nexport double(float n)=>n*2'}}];
      document.querySelector('#app').style.cssText='width:1100px;height:600px';
      const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'TEST',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',timeframes:['5m'],metadata:{pointvalue:1}},start=Date.UTC(2025,0,1),bars=Array.from({length:20},(_,i)=>({time:start+i*300000,closeTime:start+(i+1)*300000,open:100+i,high:102+i,low:99+i,close:101+i,volume:1,closed:true}));
      let checked;const app=createApp({setup:()=>()=>h(PineEditor,{modelValue:source.value,'onUpdate:modelValue':value=>source.value=value,onDiagnostics:value=>checked=value,scripts,dark:false,profileContext:()=>({symbol,timeframe:'5m',bars})})}).use(i18n);app.mount('#app');
      try{
        await waitFor(()=>monaco.editor.getEditors().length>0);const editor=monaco.editor.getEditors()[0],model=editor.getModel();
        const suggest=async(text)=>{editor.setValue(text);const line=model.getLineCount();editor.setPosition({lineNumber:line,column:model.getLineMaxColumn(line)});editor.focus();editor.trigger('test','editor.action.triggerSuggest',{});await waitFor(()=>document.querySelector('.suggest-widget.visible .monaco-list-row'));await nextTick();return document.querySelector('.suggest-widget.visible').textContent};
        const native=await suggest('//@version=6\\nindicator("Editor")\\nx=ta.');editor.trigger('test','hideSuggestWidget',{});
        editor.setValue('//@version=6\\nindicator("Editor")\\nx=ta.ema(close,');editor.setPosition({lineNumber:3,column:model.getLineMaxColumn(3)});editor.trigger('test','editor.action.triggerParameterHints',{});
        await waitFor(()=>document.querySelector('.parameter-hints-widget')?.textContent.includes('length'));const parameters=document.querySelector('.parameter-hints-widget').textContent;
        editor.trigger('test','closeParameterHints',{});
        editor.setValue('//@version=6\\nindicator("Editor")\\nx=ta.vwap(close,bar_index==1,');editor.setPosition({lineNumber:3,column:model.getLineMaxColumn(3)});editor.trigger('test','editor.action.triggerParameterHints',{});
        await waitFor(()=>document.querySelector('.parameter-hints-widget')?.textContent.includes('stdev_mult'));const vwapParameters=document.querySelector('.parameter-hints-widget').textContent;
        editor.trigger('test','closeParameterHints',{});
        editor.setValue('//@version=6\\nindicator("Editor")\\nx=ta.pivothigh(source=close,leftbars=');editor.setPosition({lineNumber:3,column:model.getLineMaxColumn(3)});editor.trigger('test','editor.action.triggerParameterHints',{});
        await waitFor(()=>document.querySelector('.parameter-hints-widget')?.textContent.includes('ta.pivothigh')&&document.querySelector('.parameter-hints-widget')?.textContent.includes('leftbars'));const pivotParameters=document.querySelector('.parameter-hints-widget').textContent;
        editor.trigger('test','closeParameterHints',{});
        const imported=await suggest('//@version=6\\nimport Demo/Stats/1 as stats\\nindicator("Editor")\\nx=stats.');editor.trigger('test','hideSuggestWidget',{});
        editor.setValue('//@version=6\\nindicator("Editor")\\nx=ta.missing_function(close)');
        await waitFor(()=>monaco.editor.getModelMarkers({owner:'pine'}).some(marker=>marker.message.includes('missing_function')));
        const semantic=monaco.editor.getModelMarkers({owner:'pine'}).map(({message,startLineNumber})=>({message,line:startLineNumber}));
        editor.setValue('//@version=6\\nindicator("Editor")\\nx = (');
        await waitFor(()=>checked?.source===model.getValue()&&checked.errors>0);const syntax=monaco.editor.getModelMarkers({owner:'pine'}).map(({message})=>message);
        editor.setValue('//@version=6\\nimport Demo/Stats/1 as stats\\nindicator("Editor")\\ndouble(float n)=>n*2\\nx=stats.double(double(close))\\nplot(ta.ema(x,2))');
        await waitFor(()=>checked?.source===model.getValue()&&checked.errors===0&&monaco.editor.getModelMarkers({owner:'pine'}).length===0);
        editor.setPosition({lineNumber:5,column:18});editor.trigger('test','editor.action.revealDefinition',{});await waitFor(()=>editor.getPosition().lineNumber===4);
        const line=editor.getPosition().lineNumber;editor.setValue('//@version=6\\nindicator("Profile")\\nplot(ta.ema(close,2))');await nextTick();
        document.querySelector('.pine-profile-tools button').click();await waitFor(()=>document.querySelector('.pine-profile-results tbody tr'));
        const profile=[...document.querySelectorAll('.pine-profile-results tbody tr')].map(row=>({name:row.cells[0].textContent.trim(),calls:Number(row.cells[1].textContent)}));
        [...document.querySelectorAll('.pine-profile-results button')].find(button=>button.textContent==='ta.ema').click();const profileLine=editor.getPosition().lineNumber;
        return {native,imported,parameters,vwapParameters,pivotParameters,semantic,syntax,definitionLine:line,profile,profileLine};
      }finally{app.unmount()}
    `)
    assert.match(result.native,/ema|alma/);assert.match(result.imported,/double/)
    assert.match(result.parameters,/source/);assert.match(result.parameters,/length/)
    assert.match(result.vwapParameters,/stdev_mult/);assert.match(result.pivotParameters,/source/);assert.match(result.pivotParameters,/leftbars/)
    assert.ok(result.semantic.some(marker=>marker.line===3&&marker.message.includes('missing_function')))
    assert.ok(result.syntax.length);assert.equal(result.definitionLine,4)
    assert.equal(result.profile.find(row=>row.name==='ta.ema').calls,20);assert.equal(result.profile.find(row=>row.name==='plot').calls,20);assert.equal(result.profileLine,3)
  }finally{await page.close()}
})
