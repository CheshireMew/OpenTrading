import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import ts from 'typescript'
import { browserSession } from './helpers/browserSession.mjs'

function load(file, modules = {}) {
  const source = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  new Function('require', 'exports', code)(id => modules[id], exports)
  return exports
}

test('halving default range rolls forward with three intervals and keeps full history available', () => {
  const { buildHalvingTimeline, halvingChartRanges } = load('modules/market/halvingTimeline.ts', { '@/theme/palette.mjs': {} })
  const date = Date.parse, first = date('2010-07-01'), today = date('2026-11-29')
  const estimate = { estimated_at: date('2028-04-12'), confirmed_halvings_after_2024: [] }
  const ranges = halvingChartRanges(buildHalvingTimeline(estimate), first, today, today)
  assert.deepEqual(ranges.recent, [date('2016-07-09'), estimate.estimated_at])
  assert.equal(ranges.domain[0], first)
  assert.ok(ranges.domain[1] > ranges.recent[1])
  const future = halvingChartRanges(buildHalvingTimeline({ estimated_at: date('2032-04-10'), confirmed_halvings_after_2024: [date('2028-04-12')] }), first, date('2030-01-01'), date('2030-01-01'))
  assert.equal(future.recent[0], date('2020-05-11'))
  assert.equal(load('modules/market/pageSnapshots.ts', { '@/composables/pageSnapshot': {} }).createDefaultHalvingSnapshot().scaleType, 'linear')
})

let session
after(async () => { await session?.close() })
const browserOptions = { timeout: 60_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }
async function drag(page, selector, delta) {
  const point = await page.evaluate(`const r=document.querySelector(input).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}`, selector)
  await page.mouse('mouseMoved', point.x, point.y)
  await page.mouse('mousePressed', point.x, point.y, 1)
  await page.mouse('mouseMoved', point.x + delta, point.y, 1)
  await page.mouse('mouseReleased', point.x + delta, point.y)
  await page.evaluate('await settle()')
}

test('halving timeline resizes and pans the actual chart, preserves scale changes and resets to three cycles', browserOptions, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    await page.viewport(1440, 1100)
    const initial = await page.evaluate(`
      const {createApp,createPinia,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      window.theme=(await import('/src/composables/useTheme.ts')).useTheme().theme;theme.value='dark';
      await import('/src/style.css');
      const {marketHistoryApi}=await import('/src/modules/market/api.ts');
      const start=Date.UTC(2010,6,1),end=Date.UTC(2026,10,29),week=7*86400000;
      const items=Array.from({length:Math.floor((end-start)/week)+1},(_,i)=>{const close=100*Math.exp(i*.007)*(1.2+.35*Math.sin(i/33));return {timestamp:start+i*week,open:close,high:close*1.02,low:close*.98,close,volume:10}});
      marketHistoryApi.getPriceHistory=async()=>({symbol:'BTCUSDT',timeframe:'1d',items});
      marketHistoryApi.getCurrentPrice=async()=>({current_price:59436,status:'fresh',timestamp:'2026-11-29T00:00:00Z'});
      marketHistoryApi.getBitcoinHalving=async()=>({block_height:974000,block_timestamp:end,next_halving_height:1050000,estimated_at:Date.UTC(2028,3,12),confirmed_halvings_after_2024:[]});
      const component=(await import('/src/views/tools/Halving.vue')).default;
      window.errors=[];window.addEventListener('error',e=>errors.push(e.message));
      window.app=createApp(component).use(createPinia()).use(i18n);app.config.errorHandler=e=>errors.push(String(e));
      document.body.style.margin='0';document.querySelector('#app').style.cssText='height:100%;overflow:auto;container:app-content / inline-size';window.vm=app.mount('#app');
      window.Chart=(await import('/src/utils/chartJsRuntime.ts')).Chart;
      window.settle=async()=>{await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
      window.wait=async check=>{const end=performance.now()+8000;while(!check()){if(performance.now()>end)throw Error('Timeline did not settle: '+JSON.stringify(errors));await new Promise(r=>setTimeout(r,20))}};
      await wait(()=>Chart.getChart(document.querySelector('canvas'))&&!document.querySelector('.animate-spin'));await settle();
      window.chart=Chart.getChart(document.querySelector('canvas'));
      window.read=()=>({from:chart.scales.x.min,to:chart.scales.x.max,scale:chart.scales.y.type});
      window.layout=()=>{const root=document.querySelector('#app'),panel=document.querySelector('.halving-chart-panel').getBoundingClientRect(),frame=document.querySelector('.halving-chart-frame').getBoundingClientRect(),summary=document.querySelector('.halving-summary-strip').getBoundingClientRect(),canvas=document.querySelector('canvas').getBoundingClientRect();return {
        chartHeight:frame.height,summaryHeight:summary.height,chartTop:frame.top,bottomGap:innerHeight-panel.bottom,scrolls:root.scrollHeight>root.clientHeight+1,
        fits:root.scrollWidth<=root.clientWidth,canvasFits:canvas.height<=frame.height&&canvas.width<=frame.width,
        removed:!document.body.textContent.includes('按平均每块')&&!document.body.textContent.includes('更新时间：'),errors};};
      document.querySelector('.chart-time-range').scrollIntoView({block:'nearest'});await settle();
      return {...read(),layout:layout(),errors};
    `)
    assert.equal(initial.from, Date.parse('2016-07-09'))
    assert.equal(initial.to, Date.parse('2028-04-12'))
    assert.equal(initial.scale, 'linear')
    assert.deepEqual(initial.errors, [])
    assert.equal(initial.layout.removed, true)
    assert.ok(initial.layout.summaryHeight < 110, JSON.stringify(initial.layout))
    assert.ok(initial.layout.chartHeight > 750, JSON.stringify(initial.layout))
    assert.ok(initial.layout.bottomGap >= 10 && initial.layout.bottomGap <= 25, JSON.stringify(initial.layout))
    assert.equal(initial.layout.scrolls, false)
    assert.equal(initial.layout.canvasFits, true)
    if (process.env.OPENTRADING_HALVING_SCREENSHOT) writeFileSync(process.env.OPENTRADING_HALVING_SCREENSHOT, await page.screenshot())
    await drag(page, '.time-range-handle[data-edge=start]', 150)
    const resized = await page.evaluate('return read()')
    assert.ok(resized.from > initial.from)
    assert.equal(resized.to, initial.to)
    await drag(page, '.time-range-handle[data-edge=end]', -80)
    const contracted = await page.evaluate('return read()')
    assert.ok(contracted.to < resized.to)
    assert.equal(contracted.from, resized.from)
    await drag(page, '.time-range-window', -70)
    const panned = await page.evaluate('return read()')
    assert.ok(panned.from < contracted.from)
    assert.ok(Math.abs((panned.to - panned.from) - (contracted.to - contracted.from)) < 2)
    const switched = await page.evaluate(`
      [...document.querySelectorAll('.app-segment-button')].find(b=>b.textContent.trim()==='对数').click();await wait(()=>chart.scales.y.type==='logarithmic');
      return read();
    `)
    assert.equal(switched.from, panned.from)
    assert.equal(switched.to, panned.to)
    const reset = await page.evaluate(`
      const buttons=[...document.querySelectorAll('.time-range-presets button')];buttons.find(b=>b.textContent==='全部').click();await wait(()=>chart.scales.x.min===Date.UTC(2010,6,1));
      const all=read();buttons.find(b=>b.textContent.includes('最近')).click();await wait(()=>chart.scales.x.min===Date.UTC(2016,6,9));
      theme.value='light';await settle();return {all,recent:read(),errors};
    `)
    assert.equal(reset.all.from, Date.parse('2010-07-01'))
    assert.equal(reset.recent.from, initial.from)
    assert.equal(reset.recent.to, initial.to)
    assert.deepEqual(reset.errors, [])
    await page.viewport(1440, 780)
    const laptop = await page.evaluate(`await settle();await new Promise(r=>setTimeout(r,180));return layout()`)
    assert.ok(laptop.chartHeight > 780 * .55, JSON.stringify(laptop))
    assert.ok(initial.layout.chartHeight - laptop.chartHeight > 300, JSON.stringify({initial:initial.layout,laptop}))
    assert.equal(laptop.scrolls, false)
    assert.equal(laptop.canvasFits, true)
    assert.ok(laptop.bottomGap >= 10 && laptop.bottomGap <= 25, JSON.stringify(laptop))
    await page.viewport(800, 900)
    const tablet = await page.evaluate(`await settle();await new Promise(r=>setTimeout(r,180));return layout()`)
    // The summary reserves its two rows during loading to keep the chart still.
    assert.ok(tablet.chartHeight >= 440, JSON.stringify(tablet))
    assert.equal(tablet.fits, true)
    assert.equal(tablet.scrolls, false)
    await page.viewport(390, 680)
    const mobile = await page.evaluate(`await settle();await new Promise(r=>setTimeout(r,180));return {...layout(),same:Chart.getChart(document.querySelector('canvas'))===chart}`)
    assert.equal(mobile.fits, true)
    assert.ok(mobile.chartHeight >= 280, JSON.stringify(mobile))
    assert.equal(mobile.canvasFits, true)
    assert.equal(mobile.same, true)
    assert.deepEqual(mobile.errors, [])
    if (process.env.OPENTRADING_HALVING_SCREENSHOT) writeFileSync(process.env.OPENTRADING_HALVING_SCREENSHOT.replace(/\.png$/, '-mobile.png'), await page.screenshot())
  } finally { await page.evaluate('app?.unmount()').catch(() => {}); await page.close() }
})

test('Bitcoin indicator timeline controls ECharts and stays in sync with its existing zoom controls', browserOptions, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    await page.viewport(940, 650)
    await page.evaluate(`
      const {createApp,nextTick}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      window.theme=(await import('/src/composables/useTheme.ts')).useTheme().theme;theme.value='dark';await import('/src/style.css');
      const component=(await import('/src/components/IndicatorChart.vue')).default;
      const history=Array.from({length:730},(_,i)=>({date:new Date(Date.UTC(2024,0,1)+i*86400000).toISOString(),value:30+Math.sin(i/20)*8+i*.03}));
      window.app=createApp(component,{indicator:{name:'Bitcoin · MVRV',indicator_id:'MVRV',history},height:'h-80'}).use(i18n);
      document.body.style.cssText='margin:0;padding:28px;background:var(--ui-panel)';app.mount('#app');
      window.settle=async()=>{await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
      window.wait=async check=>{const end=performance.now()+6000;while(!check()){if(performance.now()>end)throw Error('Indicator timeline did not settle');await new Promise(r=>setTimeout(r,20))}};
      await wait(()=>document.querySelector('.time-range-overview path').getAttribute('d'));await settle();
      const echarts=await import('/test/helpers/echartsPage.ts');
      window.chart=echarts.getInstanceByDom(document.querySelector('[_echarts_instance_]'));
      window.read=()=>({start:chart.getOption().dataZoom[0].start,end:chart.getOption().dataZoom[0].end});
    `)
    await drag(page, '.time-range-handle[data-edge=start]', 180)
    const moved = await page.evaluate('return read()')
    assert.ok(moved.start > 10)
    assert.equal(moved.end, 100)
    const controls = await page.evaluate(`
      const select=document.querySelector('.chart-navigation select');select.value='90';select.dispatchEvent(new Event('change',{bubbles:true}));await settle();
      const selected=read(),handle=Number(document.querySelector('[data-edge=start]').getAttribute('aria-valuenow'));
      theme.value='light';await settle();const themed=read();
      document.querySelector('.time-range-presets button').click();await settle();
      return {selected,handle,themed,reset:read(),sliders:chart.getOption().dataZoom.filter(z=>z.type==='slider').length};
    `)
    assert.ok(controls.selected.start > 80)
    assert.ok(controls.handle > Date.parse('2025-09-01'))
    assert.equal(controls.themed.start, controls.selected.start)
    assert.equal(controls.reset.start, 0)
    assert.equal(controls.reset.end, 100)
    assert.equal(controls.sliders, 0)
    if (process.env.OPENTRADING_INDICATOR_SCREENSHOT) await writeFileSync(process.env.OPENTRADING_INDICATOR_SCREENSHOT, await page.screenshot())
    await page.viewport(390, 680)
    const fits = await page.evaluate(`await settle();const r=document.querySelector('.chart-time-range').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth`)
    assert.equal(fits, true)
  } finally { await page.close() }
})

test('indicator refresh keeps custom dates, rolls recent presets forward and resets only for a different indicator', browserOptions, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    const result = await page.evaluate(`
      const {createApp,nextTick,ref,h}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      const Component=(await import('/src/components/IndicatorChart.vue')).default;
      const day=86400000,first=Date.UTC(2025,0,1);
      const history=(offset,length)=>Array.from({length},(_,i)=>({date:new Date(first+(offset+i)*day).toISOString(),value:i+1}));
      const indicator=ref({indicator_id:'MVRV',name:'MVRV',history:history(0,365)});
      const app=createApp({setup:()=>()=>h(Component,{indicator:indicator.value})}).use(i18n);app.mount('#app');
      const settle=async()=>{await nextTick();await nextTick();await new Promise(r=>requestAnimationFrame(r))};await settle();
      const chart=(await import('/test/helpers/echartsPage.ts')).getInstanceByDom(document.querySelector('[_echarts_instance_]'));
      const read=()=>({start:Number(document.querySelector('[data-edge=start]').getAttribute('aria-valuenow')),end:Number(document.querySelector('[data-edge=end]').getAttribute('aria-valuenow')),preset:document.querySelector('.chart-navigation select').value});
      chart.dispatchAction({type:'dataZoom',start:100/364*100,end:200/364*100});await settle();const selected=read();
      indicator.value={...indicator.value,history:history(0,366)};await settle();const appended=read();
      indicator.value={...indicator.value,history:history(-30,396)};await settle();const prepended=read();
      const select=document.querySelector('.chart-navigation select');select.value='90';select.dispatchEvent(new Event('change',{bubbles:true}));await settle();const recent=read();
      indicator.value={...indicator.value,history:history(-30,397)};await settle();const rolled=read();
      indicator.value={indicator_id:'NUPL',name:'NUPL',history:indicator.value.history};await settle();const changed=read();
      app.unmount();return {selected,appended,prepended,recent,rolled,changed,first,day};
    `)
    assert.equal(result.selected.preset, 'custom')
    for (const next of [result.appended, result.prepended]) {
      assert.ok(Math.abs(next.start - result.selected.start) < 2)
      assert.ok(Math.abs(next.end - result.selected.end) < 2)
      assert.equal(next.preset, 'custom')
    }
    assert.equal(result.recent.preset, '90')
    assert.equal(result.rolled.preset, '90')
    assert.ok(Math.abs(result.rolled.start - result.recent.start - result.day) < 2)
    assert.ok(Math.abs(result.rolled.end - result.recent.end - result.day) < 2)
    assert.equal(result.changed.preset, 'all')
    assert.equal(result.changed.start, result.first - 30 * result.day)
  } finally { await page.close() }
})

test('asset observation keeps dates on refresh and resets both panes for an explicit period change', browserOptions, async () => {
  session ??= await browserSession()
  const page = await session.page(await session.context())
  try {
    const result = await page.evaluate(`
      const {createApp,nextTick,reactive,h}=await import('/test/helpers/vuePage.ts');
      const i18n=(await import('/src/i18n/index.ts')).default;
      const Component=(await import('/src/components/market/AssetObservationChart.vue')).default;
      const day=86400000,first=Date.UTC(2024,0,1);
      const bars=length=>Array.from({length},(_,i)=>({timestamp:first+i*day,open:100,high:101,low:99,close:100,volume:1}));
      const state=reactive({bars:bars(730),drawdowns:[],peak:101,range:'all'});
      const app=createApp({setup:()=>()=>h(Component,state)}).use(i18n);app.mount('#app');
      const settle=async()=>{await nextTick();await nextTick();await new Promise(r=>requestAnimationFrame(r))};await settle();
      const chart=(await import('/test/helpers/echartsPage.ts')).getInstanceByDom(document.querySelector('[_echarts_instance_]'));
      const read=()=>{const option=chart.getOption(),zoom=option.dataZoom[0],dates=option.xAxis[0].data;return {
        from:Date.parse(dates[0])+zoom.start/100*(dates.length-1)*day,to:Date.parse(dates[0])+zoom.end/100*(dates.length-1)*day,
        zooms:option.dataZoom.map(value=>[value.start,value.end]),count:dates.length,paired:JSON.stringify(dates)===JSON.stringify(option.xAxis[1].data)}};
      chart.dispatchAction({type:'dataZoom',start:25,end:60});await settle();const selected=read();
      state.bars=bars(731);await settle();const refreshed=read();
      state.range='3m';await settle();const changed=read();app.unmount();return {selected,refreshed,changed};
    `)
    assert.ok(Math.abs(result.refreshed.from - result.selected.from) < 2)
    assert.ok(Math.abs(result.refreshed.to - result.selected.to) < 2)
    assert.equal(result.changed.paired, true)
    assert.ok(result.changed.count >= 85 && result.changed.count <= 94)
    assert.ok(result.changed.zooms.every(([start, end]) => start === 0 && end === 100))
  } finally { await page.close() }
})
