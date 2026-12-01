import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import ts from 'typescript'
import * as vue from 'vue'
import { browserSession } from './helpers/browserSession.mjs'

function feedback(t) {
  const exports = {}
  const code = ts.transpileModule(fs.readFileSync(new URL('../src/app/feedback.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  new Function('require', 'exports', code)(() => vue, exports)
  t.after(() => { for (const item of exports.feedbackMessages.value) exports.forgetFeedback(item.id) })
  return exports
}

test('feedback expires without being prolonged by polling, deduplicates and bounds the queue', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const f = feedback(t)
  f.showFeedback({ id: 'load', message: 'Cannot load', kind: 'error' })
  t.mock.timers.tick(4000)
  f.showFeedback({ id: 'load', message: 'Cannot load', kind: 'error' })
  t.mock.timers.tick(2000)
  assert.equal(f.feedbackMessages.value.length, 0)
  f.showFeedback({ id: 'load', message: 'Cannot load', kind: 'error' })
  assert.equal(f.feedbackMessages.value.length, 0, 'repeated background failures stay quiet for a minute')
  for (let i = 0; i < 4; i++) f.showFeedback({ id: 'item-' + i, message: 'Result ' + i, kind: 'success' })
  assert.deepEqual(f.feedbackMessages.value.map(item => item.id), ['item-1', 'item-2', 'item-3'])
  t.mock.timers.tick(3500)
  assert.equal(f.feedbackMessages.value.length, 0)
})

test('reading feedback pauses expiry and retry remains available without keeping a banner', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const f = feedback(t)
  let retries = 0
  const item = { id: 'retry', message: 'Try again', kind: 'error', actionLabel: 'Retry', action: () => retries++ }
  f.showFeedback(item)
  t.mock.timers.tick(2000)
  f.pauseFeedback(item.id)
  t.mock.timers.tick(20_000)
  assert.equal(f.feedbackMessages.value.length, 1)
  f.resumeFeedback(item.id)
  t.mock.timers.tick(3999)
  assert.equal(f.feedbackMessages.value.length, 1)
  f.actOnFeedback({ ...item, actionDisabled: true })
  assert.equal(retries, 0)
  f.actOnFeedback(item)
  assert.equal(retries, 1)
  assert.equal(f.feedbackMessages.value.length, 0)
  f.showFeedback(item)
  assert.equal(f.feedbackMessages.value.length, 1, 'an explicit retry can report its result again')
})

test('messages do not move page content, remain usable in dialogs and disappear on deactivation', {
  timeout: 30_000, skip: !process.env.OPENTRADING_TEST_BROWSER,
}, async t => {
  const session = await browserSession(), page = await session.page(await session.context())
  t.after(async () => { await page.close(); await session.close() })
  await page.viewport(1100, 760)
  const result = await page.evaluate(`
    const {createApp,ref,nextTick,h,KeepAlive}=await import('/test/helpers/vuePage.ts');
    const i18n=(await import('/src/i18n/index.ts')).default;
    const Feedback=(await import('/src/components/AppFeedback.vue')).default;
    const Host=(await import('/src/components/AppToastHost.vue')).default;
    const {useModalDialog,activeModalHost}=await import('/src/composables/useModalDialog.ts');
    const store=await import('/src/app/feedback.ts');
    const message=ref(''),open=ref(false),show=ref(true),retries=ref(0),local=ref('');
    const Child={setup:()=>()=>h(Feedback,{message:local.value})};
    const Blank={render:()=>h('div')};
    const app=createApp({setup(){
      const {dialogRef}=useModalDialog(open,()=>open.value=false);
      return ()=>h('main',[
        h('div',{id:'content',style:'height:400px'},'Content'),
        h(Feedback,{message:message.value,actionLabel:'Retry',onAction:()=>{retries.value++;message.value=''}}),
        h(KeepAlive,{}, {default:()=>h(show.value?Child:Blank)}),
        open.value?h('div',{ref:dialogRef,role:'dialog',tabindex:-1},[h('button','Dialog control')]):null,
        h(Host),
      ]);
    }}).use(i18n);
    app.mount('#app');await nextTick();
    const settle=async()=>{await nextTick();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))};
    const position=()=>{const r=document.querySelector('#content').getBoundingClientRect();return [r.top,r.height]};
    const before=position();message.value='Operation failed';await settle();
    const noMovement=JSON.stringify(position())===JSON.stringify(before),outsidePage=!document.querySelector('#app').contains(document.querySelector('.app-toasts'));
    document.querySelector('.app-toast-action').click();await settle();const retried=retries.value===1&&store.feedbackMessages.value.length===0;
    open.value=true;await settle();message.value='Dialog operation failed';await settle();
    const toast=document.querySelector('.app-toast'),inDialog=!!toast.closest('[role=dialog]')&&!toast.closest('[inert]');
    toast.querySelector('.app-toast-action').click();await settle();const dialogRetry=retries.value===2;
    open.value=false;await settle();const released=activeModalHost.value===null&&document.querySelector('.app-toasts').parentElement===document.body;
    local.value='Page operation failed';await settle();show.value=false;await settle();const cleaned=store.feedbackMessages.value.length===0;
    app.unmount();return {noMovement,outsidePage,retried,inDialog,dialogRetry,released,cleaned};
  `)
  assert.deepEqual(result, { noMovement: true, outsidePage: true, retried: true, inDialog: true, dialogRetry: true, released: true, cleaned: true })
})
