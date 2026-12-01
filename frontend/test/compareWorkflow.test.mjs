import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { browserSession } from './helpers/browserSession.mjs'

let session
after(async () => { await session?.close() })

test('comparison waits for explicit submission and preserves results across navigation and chart changes', {
  timeout: 45_000,
  skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1',
}, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  const prices = Array.from({ length: 24 }, (_, i) => ({ time: 1704067200 + i * 3600, open: 100 + i, high: 103 + i, low: 98 + i, close: 101 + i }))
  const fixture = process.env.OPENTRADING_COMPARE_NATIVE_DATA
    ? JSON.parse(await readFile(process.env.OPENTRADING_COMPARE_NATIVE_DATA, 'utf8'))
    : { data_a: prices, data_b: prices.map(row => ({ time: row.time, ...Object.fromEntries(['open', 'high', 'low', 'close'].map(key => [key, row[key] * .05])) })),
      ratio_ohlc: prices.map((row, i) => ({ ...row, open: 20 + i * .1, high: 21 + i * .1, low: 19 + i * .1, close: 20 + i * .1 + (i % 2 ? -.4 : .3) })),
      ratio_price_basis: 'inverse_exchange_pair', ratio_source_symbol: 'ETH/BTC', ratio_source_exchange: 'binance',
      statistics: { aligned_points: prices.length, symbol_a_return_pct: 1, symbol_b_return_pct: 2, excess_return_pct: -1, return_correlation: .9 } }
  try {
    await page.viewport(1914, 932)
    const initial = await page.evaluate(`
      const {createApp,h,ref,KeepAlive,nextTick,createRouter,createMemoryHistory}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';window.i18n=i18n;
      window.theme=(await import('/src/composables/useTheme.ts')).useTheme().theme;theme.value='dark';
      const {toolsApi}=await import('/src/modules/tools/api.ts');
      const {marketCatalogApi}=await import('/src/modules/market/api.ts');
      toolsApi.getContract=async()=>({compare_defaults:{symbol_a:'BTC',symbol_b:'ETH',days:1,timeframe:'1h'}});
      marketCatalogApi.getSymbols=async()=>['BTC','ETH','SOL'].map(base=>({symbol:base+'/USDT',name:base+'/USDT',asset_class:'crypto',currency:'USDT',market:'CRYPTO'}));
      window.calls=0;window.payloads=[];toolsApi.comparePairs=async payload=>{calls++;payloads.push(payload);return structuredClone(input)};
      localStorage.setItem('opentrading_page_snapshot:tools:compare',JSON.stringify({version:2,savedAt:Date.now(),data:{config:{symbolA:'BTC',symbolB:'SOL',days:1,timeframe:'1h'}}}));
      localStorage.setItem('opentrading:layout:compare','focus');
      window.errors=[];window.addEventListener('error',event=>errors.push(event.message));
      await import('/src/style.css');document.body.style.margin='0';
      document.querySelector('#app').style.cssText='container:app-content / inline-size;min-height:100dvh;margin-left:150px;width:calc(100% - 150px)';
      const router=createRouter({history:createMemoryHistory(),routes:[{path:'/',name:'Compare',component:{render:()=>null}},{path:'/elsewhere',name:'Other',component:{render:()=>null}}]});await router.push('/');await router.isReady();window.router=router;
      const Compare=(await import('/src/views/tools/Compare.vue')).default,pageRef=ref(),Other={render:()=>h('p','Other page')};
      const app=createApp({setup:()=>()=>h(KeepAlive,null,{default:()=>h(router.currentRoute.value.name==='Compare'?Compare:Other,{ref:pageRef})})}).use(i18n).use(router);app.config.errorHandler=error=>errors.push(String(error));window.app=app;app.mount('#app');window.vm=pageRef.value;
      window.wait=async check=>{const end=performance.now()+6000;while(!check()){if(performance.now()>end)throw Error('Compare did not settle: '+check+' '+errors.join(';'));await new Promise(r=>setTimeout(r,20))}};
      window.settle=async()=>{await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(r))))};
      window.refs=()=>['chartRatioRef','chartARef','chartBRef'].map(key=>vm.$.setupState[key]);
      await wait(()=>vm.$.setupState.ready);await settle();
      const beforeSubmit={calls,symbolB:vm.$.setupState.config.symbolB,charts:document.querySelectorAll('[data-chart]').length,
        loading:!!document.querySelector('[role=status]'),canSubmit:!document.querySelector('.compare-submit').disabled};
      await router.push('/?symbol_a=BTC&symbol_b=ETH');await settle();
      const afterRouteChange={calls,symbolB:vm.$.setupState.config.symbolB,charts:document.querySelectorAll('[data-chart]').length};
      document.querySelector('.compare-submit').click();
      await wait(()=>refs().every(ref=>ref?.isReady()));await settle();await wait(()=>refs().every(ref=>!ref.isResizing()));
      window.WorkspaceRenderer=(await import('/src/modules/chartWorkspace/chartPresentation.ts')).WorkspaceRenderer;window.charts=refs().map(ref=>ref.chart);
      window.visible=()=>[...document.querySelectorAll('[data-chart]')].filter(panel=>panel.getBoundingClientRect().width>0).map(panel=>panel.dataset.chart);
      window.geometry=()=>{const ratio=document.querySelector('[data-chart=ratio]').getBoundingClientRect(),plot=document.querySelector('[data-chart=ratio] .market-chart-host').getBoundingClientRect(),overview=document.querySelector('.compare-overview').getBoundingClientRect();
        return {top:ratio.top,bottom:ratio.bottom,height:ratio.height,plotHeight:plot.height,overviewHeight:overview.height,fits:document.documentElement.scrollWidth<=innerWidth}};
      window.renderers=refs().map(ref=>(window.WorkspaceRenderer).forHost(ref.workspace.active.host));const series=renderers[0];
      return {type:charts[0].renderer.name,first:series.priceBars[0],last:series.priceBars.at(-1),
        headerButtons:document.querySelectorAll('.app-workspace-header button').length,buttons:document.querySelectorAll('.compare-expand-chart').length,
        visible:visible(),hint:document.querySelector('[data-chart=ratio] h2').title,
        colors:[series.getConfig().candles.upColor,series.getConfig().candles.downColor],ranges:refs().map(ref=>ref.getVisibleRange()),geometry:geometry(),beforeSubmit,afterRouteChange,payloads,calls,errors};
    `, fixture)
    assert.deepEqual(initial.beforeSubmit, { calls:0, symbolB:'SOL', charts:0, loading:false, canSubmit:true })
    assert.deepEqual(initial.afterRouteChange, { calls:0, symbolB:'ETH', charts:0 })
    assert.deepEqual(initial.payloads, [{ symbol_a:'BTC', symbol_b:'ETH', days:1, timeframe:'1h' }])
    assert.equal(initial.type, 'native')
    assert.deepEqual(initial.first, { ...fixture.ratio_ohlc[0], time:fixture.ratio_ohlc[0].time*1000, volume:0 })
    assert.deepEqual(initial.last, { ...fixture.ratio_ohlc.at(-1), time:fixture.ratio_ohlc.at(-1).time*1000, volume:0 })
    assert.equal(initial.headerButtons, 0)
    assert.equal(initial.buttons, 3)
    assert.deepEqual(initial.visible, ['ratio', 'a', 'b'])
    assert.match(initial.hint, /BINANCE.*ETH\/BTC/)
    assert.notEqual(...initial.colors)
    assert.equal(initial.calls, 1)
    assert.deepEqual(initial.errors, [])
    assert.ok(initial.geometry.top < 190, JSON.stringify(initial.geometry))
    assert.ok(initial.geometry.plotHeight > 620, JSON.stringify(initial.geometry))
    assert.ok(initial.geometry.bottom <= 932, JSON.stringify(initial.geometry))
    assert.equal(initial.geometry.fits, true)
    for (const range of initial.ranges) { assert.ok(Math.abs(range.from-(fixture.ratio_ohlc[0].time-1800)*1000)<1, JSON.stringify(initial.ranges)); assert.ok(Math.abs(range.to-(fixture.ratio_ohlc.at(-1).time+1800)*1000)<1, JSON.stringify(initial.ranges)) }
    if (process.env.OPENTRADING_COMPARE_SCREENSHOT) await writeFile(process.env.OPENTRADING_COMPARE_SCREENSHOT, await page.screenshot())

    const expected = { from:fixture.ratio_ohlc[2].time*1000, to:fixture.ratio_ohlc[12].time*1000 };
    const linked = await page.evaluate(`charts[1].setVisibleRange(input);await settle();return refs().map(ref=>ref.getVisibleRange())`, expected)
    for (const range of linked) { assert.ok(Math.abs(range.from - expected.from) < 1); assert.ok(Math.abs(range.to - expected.to) < 1) }
    for (const id of ['ratio', 'a', 'b']) {
      const result = await page.evaluate(`
        const panel=document.querySelector('[data-chart='+input+']'),before=panel.getBoundingClientRect();panel.querySelector('button.compare-expand-chart').click();await settle();
        await wait(()=>refs().every(ref=>!ref.isResizing()));
        const after=panel.getBoundingClientRect(),button=panel.querySelector('button.compare-expand-chart').getBoundingClientRect(),plot=panel.querySelector('.market-chart-host').getBoundingClientRect();
        const result={visible:visible(),grew:input==='ratio'?after.height>before.height:after.width>before.width+200,
          same:refs().every((ref,i)=>ref.chart===charts[i]),footer:button.top>=plot.bottom,right:after.right-button.right<25,pressed:panel.querySelector('button.compare-expand-chart').getAttribute('aria-pressed'),
          top:after.top,bottom:after.bottom,plotHeight:plot.height,hiddenOverview:document.querySelector('.compare-overview').getBoundingClientRect().height===0};
        panel.querySelector('button.compare-expand-chart').click();await settle();await wait(()=>refs().every(ref=>!ref.isResizing()));await settle();
        return {...result,restored:visible(),ranges:refs().map(ref=>ref.getVisibleRange()),calls,errors};
      `, id)
      assert.deepEqual(result.visible, [id])
      assert.equal(result.grew, true)
      assert.equal(result.same, true)
      assert.equal(result.footer, true)
      assert.equal(result.right, true)
      assert.equal(result.pressed, 'true')
      assert.equal(result.hiddenOverview, true)
      assert.ok(result.top < 25 && result.bottom <= 932, JSON.stringify(result))
      assert.ok(result.plotHeight > 780, JSON.stringify(result))
      assert.deepEqual(result.restored, ['ratio', 'a', 'b'])
      for (const range of result.ranges) { assert.ok(Math.abs(range.from - expected.from) < 1, JSON.stringify(result)); assert.ok(Math.abs(range.to - expected.to) < 1, JSON.stringify(result)) }
      assert.equal(result.calls, 1)
      assert.deepEqual(result.errors, [])
    }
    await page.viewport(1280, 780)
    const shorter = await page.evaluate(`await settle();await wait(()=>refs().every(ref=>!ref.isResizing()));return {...geometry(),ranges:refs().map(ref=>ref.getVisibleRange()),calls,errors}`)
    assert.ok(shorter.top < 240 && shorter.plotHeight > 440, JSON.stringify(shorter))
    assert.ok(shorter.bottom <= 780 && shorter.fits, JSON.stringify(shorter))
    assert.equal(shorter.calls, 1)
    assert.deepEqual(shorter.errors, [])
    for (const range of shorter.ranges) { assert.ok(Math.abs(range.from - expected.from) < 1, JSON.stringify({ shorter, expected })); assert.ok(Math.abs(range.to - expected.to) < 1, JSON.stringify({ shorter, expected })) }
    await page.viewport(390, 780)
    const mobile = await page.evaluate(`
      document.querySelector('#app').style.cssText='container:app-content / inline-size;min-height:100dvh';theme.value='light';i18n.global.locale.value='en';await settle();
      await Promise.all(document.getAnimations().filter(animation=>animation instanceof CSSTransition).map(animation=>animation.finished.catch(()=>{})));await settle();
      const panel=document.querySelector('[data-chart=ratio]'),heading=panel.querySelector('h2').getBoundingClientRect(),controls=panel.querySelector('.vela-widget-topbar').getBoundingClientRect();
      return {fits:document.documentElement.scrollWidth<=innerWidth,visible:visible(),title:panel.querySelector('h2').textContent,
        separated:heading.right<=controls.left||heading.bottom<=controls.top,geometry:geometry(),calls,errors};
    `)
    assert.equal(mobile.fits, true)
    assert.deepEqual(mobile.visible, ['ratio', 'a', 'b'])
    assert.equal(mobile.title, 'Ratio candles: BTC / ETH')
    assert.equal(mobile.separated, true)
    assert.ok(mobile.geometry.top < 350 && mobile.geometry.plotHeight > 300, JSON.stringify(mobile.geometry))
    assert.equal(mobile.calls, 1)
    assert.deepEqual(mobile.errors, [])
    if (process.env.OPENTRADING_COMPARE_MOBILE_SCREENSHOT) await writeFile(process.env.OPENTRADING_COMPARE_MOBILE_SCREENSHOT, await page.screenshot())
    const mobileExpanded = await page.evaluate(`
      document.querySelector('[data-chart=ratio] .compare-expand-chart').click();await settle();await wait(()=>refs().every(ref=>!ref.isResizing()));
      const expanded=geometry();document.querySelector('[data-chart=ratio] .compare-expand-chart').click();await settle();
      return {expanded,ranges:refs().map(ref=>ref.getVisibleRange()),calls,errors};
    `)
    assert.ok(mobileExpanded.expanded.top < 20 && mobileExpanded.expanded.plotHeight > 650, JSON.stringify(mobileExpanded))
    assert.equal(mobileExpanded.calls, 1)
    assert.deepEqual(mobileExpanded.errors, [])

    const revisited = await page.evaluate(`
      await router.push('/elsewhere');await settle();await router.push('/');await settle();
      await wait(()=>refs().every(ref=>ref?.isReady()&&!ref.isResizing()));
      return {calls,same:refs().every((ref,i)=>ref.chart===charts[i]),visible:visible(),symbolB:vm.$.setupState.config.symbolB,errors};
    `)
    assert.deepEqual(revisited, { calls:1, same:true, visible:['ratio','a','b'], symbolB:'ETH', errors:[] })

    const changed = await page.evaluate(`
      await router.push('/?symbol_a=BTC&symbol_b=SOL');await settle();
      return {calls,symbolB:vm.$.setupState.config.symbolB,charts:document.querySelectorAll('[data-chart]').length,
        statistics:document.querySelectorAll('.compare-metrics').length,canSubmit:!document.querySelector('.compare-submit').disabled,errors};
    `)
    assert.deepEqual(changed, { calls:1, symbolB:'SOL', charts:0, statistics:0, canSubmit:true, errors:[] })
  } finally { await page.evaluate('app?.unmount()').catch(() => {}); await page.close() }
})
