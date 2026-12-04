import assert from 'node:assert/strict'
import test,{after} from 'node:test'
import {browserSession} from './helpers/browserSession.mjs'
import {mountWorkspace} from './helpers/workspaceHarness.mjs'
import {installVisibilityProbe} from './helpers/visibility.mjs'

let session
after(async()=>{await session?.close()})
const options={timeout:60000,skip:!process.env.OPENTRADING_TEST_BROWSER||process.env.OPENTRADING_TEST_COLLECT==='1'}
async function escape(page){
  await page.command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
  await page.command('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
  await page.evaluate('await settle()')
}

for(const [width,language] of [[1440,'zh-CN'],[390,'zh-CN'],[1440,'en']])test(`menus and short indicator forms fit their contents at ${width}px ${language}`,options,async()=>{
  session??=await browserSession({publicSite:false})
  const page=await session.page(await session.context())
  try{
    await page.viewport(width,700);await installVisibilityProbe(page)
    assert.deepEqual(await mountWorkspace(page),[])
    const trigger=await page.evaluate(`
      (await import('/src/i18n/index.ts')).default.global.locale.value=input;await settle();
      for(const symbol of [...catalog,...setup.symbols])if(symbol.market==='spot'){
        symbol.metadata.custom_timeframes={s:299,m:1440,h:24,d:365,w:52,M:12};symbol.metadata.tick_timeframes=['1T','10T','100T','1000T'];
      }
      await setup.chart.setPeriod('5');await workspace.active.chart.historyComplete();await settle();
      const field=document.querySelector('.cw-cell-timeframe'),r=field.getBoundingClientRect(),context=document.createElement('canvas').getContext('2d');context.font=getComputedStyle(field).font;
      return {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,text:context.measureText(field.selectedOptions[0].textContent).width};
    `,language)
    assert.ok(trigger.width-trigger.text<=28,JSON.stringify(trigger))
    await page.mouse('mousePressed',trigger.x,trigger.y,1);await page.mouse('mouseReleased',trigger.x,trigger.y)
    const picker=await page.evaluate(`
      await settle();const field=document.querySelector('.cw-cell-timeframe');
      const rows=[...field.options].map(option=>{const range=document.createRange();range.selectNodeContents(option);const r=option.getBoundingClientRect(),text=range.getBoundingClientRect();return {label:option.textContent,text:text.width,width:r.width,left:text.left-r.left,right:r.right-text.right}});
      const longest=rows.reduce((a,b)=>a.text>b.text?a:b);return {open:field.matches(':open'),longest};
    `)
    assert.equal(picker.open,true)
    assert.ok(picker.longest.left<=10&&picker.longest.right<=10,JSON.stringify(picker))
    const choice=await page.evaluate(`
      const option=[...document.querySelector('.cw-cell-timeframe').options].find(option=>option.value==='15');option.scrollIntoView({block:'nearest'});await settle();const r=option.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};
    `)
    await page.mouse('mousePressed',choice.x,choice.y,1);await page.mouse('mouseReleased',choice.x,choice.y)
    assert.equal(await page.evaluate(`await waitFor(()=>workspace.active.timeframe==='15');await workspace.active.chart.historyComplete();return document.querySelector('.cw-cell-timeframe').value`),'15')
    const menu=await page.evaluate(`
      window.openContext=async()=>{const canvas=workspace.active.host.querySelector('canvas'),r=canvas.getBoundingClientRect();canvas.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:r.x+r.width/2,clientY:r.y+r.height/3}));await waitFor(()=>document.querySelector('.vela-menu[data-state=open]'));await settle()};
      await openContext();
      const menu=document.querySelector('.vela-menu[data-state=open]'),row=menu.querySelector('[data-vei-id=reset-view]'),label=row.querySelector('.vela-menu-label'),icon=row.querySelector(':scope>.cw-menu-icon');
      const normal={inset:icon.getBoundingClientRect().left-menu.getBoundingClientRect().left,label:label.getBoundingClientRect().left-row.getBoundingClientRect().left};
      menu.querySelector('[data-vei-id=invert]').click();await settle();await openContext();
      const checked=document.querySelector('.vela-menu[data-state=open] [data-vei-id=invert]'),mark=checked.querySelector('.vela-menu-mark');
      return {normal,checked:{active:checked.hasAttribute('data-checkmark'),mark:mark.getBoundingClientRect().width,icon:getComputedStyle(checked.querySelector(':scope>.cw-menu-icon')).display,label:checked.querySelector('.vela-menu-label').getBoundingClientRect().left-checked.getBoundingClientRect().left}};
    `)
    assert.ok(menu.normal.inset<=18,JSON.stringify(menu))
    assert.equal(menu.checked.active,true);assert.equal(menu.checked.mark,16);assert.equal(menu.checked.icon,'none')
    assert.ok(Math.abs(menu.normal.label-menu.checked.label)<1,JSON.stringify(menu))
    await escape(page)
    const forms=await page.evaluate(`
      const result=[];
      for(const type of ['ema','rsi','volume']){
        const handle=workspace.active.chart.addNativeIndicator(type);await settle();renderer().openIndicatorSettings(handle.id);await waitFor(()=>document.querySelector('.vela-ind-dialog'));await settle();
        await Promise.all(document.querySelector('.vela-ind-dialog').getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{})));
        const dialog=document.querySelector('.vela-ind-dialog'),body=dialog.querySelector('.vela-dialog-body');
        const controls=[...body.querySelectorAll('input,select,button,label')].filter(node=>node.checkVisibility({checkVisibilityCSS:true,checkOpacity:true}));
        const tail=body.getBoundingClientRect().bottom-Math.max(...controls.map(node=>node.getBoundingClientRect().bottom));
        result.push({type,height:dialog.getBoundingClientRect().height,tail,visibility:await auditVisibility(dialog)});
        workspace.active.chart.renderer.closeDialogs();handle.remove();await settle();
      }
      document.querySelector('.cw-periods summary').click();await settle();const popup=document.querySelector('.cw-period-menu');const periods={width:popup.getBoundingClientRect().width,visibility:await auditVisibility(popup)};
      popup.querySelector('[data-add-custom-period]').click();await settle();const custom={width:popup.getBoundingClientRect().width,visibility:await auditVisibility(popup)};
      document.querySelector('.cw-periods summary').click();await settle();
      app.unmount();return {result,periods,custom,errors};
    `)
    assert.deepEqual(forms.errors,[])
    for(const form of forms.result){assert.ok(form.height<420&&form.tail<=32,JSON.stringify(form));assert.deepEqual(form.visibility.blocked,[],JSON.stringify(form))}
    assert.ok(forms.periods.width<=200,JSON.stringify(forms.periods));assert.ok(forms.custom.width<=280,JSON.stringify(forms.custom))
    assert.deepEqual(forms.periods.visibility.blocked,[]);assert.deepEqual(forms.custom.visibility.blocked,[])
  }finally{await page.close()}
})

test('a small count does not reserve empty digits and large counts remain readable',options,async()=>{
  session??=await browserSession({publicSite:false});const page=await session.page(await session.context())
  try{
    const result=await page.evaluate(`
      await import('/src/style.css');const {createApp,h}=await import('/test/helpers/vuePage.ts'),{default:Tabs}=await import('/src/components/AppTabs.vue');
      const app=createApp({render:()=>h(Tabs,{id:'counts',label:'Counts',modelValue:'a',tabs:[{id:'a',label:'A',count:0},{id:'b',label:'B',count:24680}]})});app.mount('#app');
      const rows=[...document.querySelectorAll('.app-tab-count')].map(node=>{const range=document.createRange();range.selectNodeContents(node);return {value:node.textContent,width:node.getBoundingClientRect().width,textWidth:range.getBoundingClientRect().width,overflow:node.scrollWidth>node.clientWidth}});app.unmount();return rows;
    `)
    assert.ok(result[0].width<=28,JSON.stringify(result));assert.equal(result[1].value,'24680');assert.equal(result[1].overflow,false)
    assert.ok(result[1].width>=result[1].textWidth+12,JSON.stringify(result))
  }finally{await page.close()}
})
