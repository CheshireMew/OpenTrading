import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { browserSession } from './helpers/browserSession.mjs'

const end = Date.UTC(2026, 10, 28)
const history = (days, offset = 0) => Array.from({ length: days }, (_, i) => ({ date: new Date(end - (days - i - 1) * 86400000).toISOString().slice(0, 10), value: 900 + offset + Math.sin(i / 15) * 20 + i / 10 }))
const indicators = [
  ['TGA', '美国财政部现金账户', 'M USD', true], ['SOFR_IORB', 'SOFR-IORB 利差', 'bp', true],
  ['NET_LIQUIDITY', '净流动性', 'M USD', false], ['M2', '美国 M2 货币供应', 'B USD', false],
].map(([indicator_id, name, unit, is_scored], i) => ({ indicator_id, name, unit, is_scored, current_value: 930 + i,
  group_label: '政策与准备金池', group_description: '美元市场指标', description: `${name}的历史观测。`, last_updated: '2026-11-28',
  data_lag_days: 1, is_stale: false, history: i === 3 ? [] : history(50, i) }))
const fixture = { schema_version: 'signal-lab.liquidity.v1', score: 42, raw_score: .2, state: '正常', tone: 'normal', coverage: 96,
  updated_at: '2026-11-29', data_scope_note: '公开数据', thresholds: { p20: 20, p50: 50, p80: 80, sample_size: 520 },
  history: history(80).map(row => ({ date: row.date, score: row.value / 20 })), alerts: [], indicators,
  components: indicators.slice(0, 2).map(item => ({ indicator_id: item.indicator_id, score: 50, z_score: .01, percentile: 53.1, effective_weight: 21.7, contribution: .001 })) }
const prepare = `
  const {createApp,h,ref,KeepAlive,nextTick}=await import('/test/helpers/vuePage.ts');
  window.i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
  window.theme=(await import('/src/composables/useTheme.ts')).useTheme().theme;theme.value='dark';
  await import('/src/style.css');document.body.style.margin='0';document.querySelector('#app').style.cssText='min-height:100dvh;container:app-content / inline-size';
  const SignalLab=(await import('/src/views/indicators/SignalLab.vue')).default;
  const AppToastHost=(await import('/src/components/AppToastHost.vue')).default;
  window.shown=ref(true);window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
  window.app=createApp({setup:()=>()=>h('div',[h(KeepAlive,null,()=>shown.value?h(SignalLab,{embedded:true}):h('div','Other section')),h(AppToastHost)])}).use(i18n);
  app.config.errorHandler=e=>errors.push(String(e));app.mount('#app');
  window.wait=async check=>{const end=performance.now()+6000;while(!check()){if(performance.now()>end)throw Error('Indicator detail did not settle: '+check+' '+errors.join(';'));await new Promise(r=>setTimeout(r,20))}};
  window.settle=async()=>{await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))};
  window.chart=()=>{const node=document.querySelector('.liquidity-detail-plot');return node&&getChart(node)};
  window.getChart=(await import('/test/helpers/echartsPage.ts')).getInstanceByDom;
  window.open=async(index,spark=false)=>{const node=document.querySelectorAll(spark?'.indicator-spark-open':'.indicator-open')[index];node.focus({preventScroll:true});node.click();await settle();};
  window.close=async()=>{document.querySelector('.liquidity-detail-header button').click();await settle();};
  await wait(()=>document.querySelectorAll('.indicator-open').length===4);await settle();
`
let session
after(async () => { await session?.close() })
const options = { timeout: 45_000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }

test('liquidity indicators open full interactive histories without expanding the table or reading other series', options, async () => {
  session ??= await browserSession()
  let overviewReads = 0
  const reads = []
  session.respond('/api/v1/signal-lab/liquidity', () => { overviewReads++; return fixture })
  session.respond('/api/v1/signal-lab/liquidity/indicator', request => {
    const query = new URL(request.url, 'http://localhost').searchParams, id = query.get('indicator_id'), days = Number(query.get('days'))
    reads.push({ id, days })
    const item = indicators.find(item => item.indicator_id === id)
    return { ...item, history: id === 'M2' ? [] : history(days, indicators.indexOf(item)) }
  })
  const page = await session.page(await session.context())
  try {
    await page.viewport(1440, 932)
    await page.evaluate(prepare)
    assert.equal(reads.length, 0)
    const opened = await page.evaluate(`
      document.querySelector('.indicator-table').scrollIntoView({block:'start'});await settle();window.scrollBefore=scrollY;
      window.rowHeight=document.querySelector('.indicator-row').getBoundingClientRect().height;
      await open(0);await wait(()=>chart()?.getOption().series?.[0]?.data.length===365);await settle();
      const r=document.querySelector('.liquidity-detail-dialog').getBoundingClientRect(),plot=document.querySelector('.liquidity-detail-plot').getBoundingClientRect();
      chart().dispatchAction({type:'showTip',seriesIndex:0,dataIndex:100});await settle();
      return {title:document.querySelector('[role=dialog] h2').textContent,points:chart().getOption().xAxis[0].data.length,
        plot:plot.height,fits:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight,
        locked:document.body.style.overflow==='hidden',inert:document.querySelector('#app').inert,focused:document.activeElement===document.querySelector('.liquidity-detail-header button'),
        tooltip:document.querySelector('[role=dialog]').innerText.includes('M USD'),errors};
    `)
    assert.equal(opened.title, '美国财政部现金账户')
    assert.equal(opened.points, 365)
    assert.ok(opened.plot > 350, JSON.stringify(opened))
    for (const key of ['fits', 'locked', 'inert', 'focused', 'tooltip']) assert.equal(opened[key], true, key)
    assert.deepEqual(opened.errors, [])
    assert.deepEqual(reads, [{ id: 'TGA', days: 365 }])

    const zoomed = await page.evaluate(`
      document.querySelector('.liquidity-detail-dialog .chart-navigation button').click();await settle();const zoom=chart().getOption().dataZoom[0];
      document.querySelector('.liquidity-detail-dialog .chart-navigation button:last-child').click();await settle();
      const handle=document.querySelector('.liquidity-detail-dialog .time-range-handle[data-edge=start]');handle.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));await settle();
      const dragged=chart().getOption().dataZoom[0].start;
      document.querySelectorAll('.liquidity-detail-periods button')[2].click();await wait(()=>chart()?.getOption().series?.[0]?.data.length===1095);await settle();
      return {zoom:zoom.end-zoom.start,dragged,range:document.querySelector('.liquidity-detail-periods [aria-pressed=true]').textContent,points:chart().getOption().xAxis[0].data.length,
        start:chart().getOption().dataZoom[0].start,end:chart().getOption().dataZoom[0].end};
    `)
    assert.ok(zoomed.zoom < 100 && zoomed.dragged > 0)
    assert.equal(zoomed.points, 1095)
    assert.equal(zoomed.start, 0); assert.equal(zoomed.end, 100)
    assert.equal(reads.length, 2)
    if (process.env.OPENTRADING_TEST_ARTIFACTS) await writeFile(path.join(process.env.OPENTRADING_TEST_ARTIFACTS, 'indicator-desktop.png'), await page.screenshot())
    const restored = await page.evaluate(`
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await settle();
      return {closed:!document.querySelector('[role=dialog]'),focus:document.activeElement===document.querySelector('.indicator-open'),
        scroll:Math.abs(scrollY-scrollBefore)<2,height:document.querySelector('.indicator-row').getBoundingClientRect().height===rowHeight,inert:document.querySelector('#app').inert,overflow:document.body.style.overflow};
    `)
    assert.deepEqual(restored, { closed: true, focus: true, scroll: true, height: true, inert: false, overflow: '' })
    const reopened = await page.evaluate(`
      await open(0,true);await wait(()=>chart()?.getOption().series?.[0]?.data.length===1095);await settle();
      const period=document.querySelector('.liquidity-detail-periods [aria-pressed=true]').textContent;
      document.querySelectorAll('.liquidity-detail-periods button')[1].click();await wait(()=>chart()?.getOption().series?.[0]?.data.length===365);await settle();
      const start=chart().getOption().dataZoom[0].start;await close();return {period,start};
    `)
    assert.equal(reopened.period, zoomed.range)
    assert.ok(Math.abs(reopened.start-zoomed.dragged)<0.001, JSON.stringify({reopened,zoomed}))
    assert.equal(reads.length, 2, 'Reopening the same history uses the page cache')
    await page.evaluate(`await open(1,true);await wait(()=>chart()?.getOption().series?.[0]?.data.length===365);await close();await open(2);await wait(()=>chart()?.getOption().series?.[0]?.data.length===365);await close();await open(3);await wait(()=>document.querySelector('.liquidity-detail-empty'));await close();`)
    assert.deepEqual(reads.map(item => item.id), ['TGA', 'TGA', 'SOFR_IORB', 'NET_LIQUIDITY', 'M2'])
    assert.equal(overviewReads, 1)

    await page.viewport(390, 780)
    const mobile = await page.evaluate(`
      i18n.global.locale.value='en';theme.value='light';await settle();await Promise.all(document.getAnimations().filter(a=>a instanceof CSSTransition).map(a=>a.finished.catch(()=>{})));
      await open(0);await wait(()=>chart());await settle();
      const r=document.querySelector('[role=dialog]').getBoundingClientRect();
      const info={fits:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight,bodyFits:document.documentElement.scrollWidth<=innerWidth,
        plot:document.querySelector('.liquidity-detail-plot').getBoundingClientRect().height,heading:document.querySelector('[role=dialog] h2').textContent,errors};
      return info;
    `)
    assert.equal(mobile.fits, true); assert.equal(mobile.bodyFits, true); assert.ok(mobile.plot >= 240)
    assert.deepEqual(mobile.errors, [])
    if (process.env.OPENTRADING_TEST_ARTIFACTS) await writeFile(path.join(process.env.OPENTRADING_TEST_ARTIFACTS, 'indicator-mobile.png'), await page.screenshot())
    const hidden = await page.evaluate(`shown.value=false;await settle();return {closed:!document.querySelector('[role=dialog]'),locked:document.body.style.overflow==='hidden',inert:document.querySelector('#app').inert,errors}`)
    assert.deepEqual(hidden, { closed: true, locked: false, inert: false, errors: [] })
    assert.equal(overviewReads, 1)
  } finally { await page.evaluate('app?.unmount()').catch(() => {}); await page.close() }
})

test('failed history reads can retry and closing a pending detail cannot reopen it', options, async () => {
  session ??= await browserSession()
  let fail = true, pending, reads = 0
  session.respond('/api/v1/signal-lab/liquidity', fixture)
  session.respond('/api/v1/signal-lab/liquidity/indicator', async request => {
    reads++
    if (fail) throw Error('History unavailable')
    const days = Number(new URL(request.url, 'http://localhost').searchParams.get('days'))
    if (days === 1095) await new Promise(resolve => { pending = resolve })
    return { ...indicators[0], history: history(days) }
  })
  const page = await session.page(await session.context())
  try {
    await page.evaluate(`${prepare}await open(0);await wait(()=>document.querySelector('.app-toast-error'));return errors`)
    assert.equal(reads, 1)
    fail = false
    await page.evaluate(`document.querySelector('.app-toast-error .app-toast-action').click();await wait(()=>chart()?.getOption().series?.[0]?.data.length===365);await settle();document.querySelectorAll('.liquidity-detail-periods button')[2].click();await settle();`)
    for (let i = 0; !pending && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(pending, 'Long-range request reached the server fixture')
    await page.evaluate(`await wait(()=>document.querySelector('.liquidity-detail-content').getAttribute('aria-busy')==='true');await close();`)
    pending?.()
    const closed = await page.evaluate(`await settle();return {closed:!document.querySelector('[role=dialog]'),rows:document.querySelectorAll('.indicator-row').length,errors}`)
    assert.deepEqual(closed, { closed: true, rows: 4, errors: [] })
  } finally { pending?.(); await page.evaluate('app?.unmount()').catch(() => {}); await page.close() }
})

test('stale liquidity is excluded from the current gauge while dated history remains visible',options,async()=>{
  session??=await browserSession()
  const stale={...fixture,score:null,raw_score:null,coverage:0,indicators:indicators.map(item=>({...item,is_stale:item.is_scored}))}
  session.respond('/api/v1/signal-lab/liquidity',stale)
  const page=await session.page(await session.context())
  try{
    await page.evaluate(prepare)
    const result=await page.evaluate(`await wait(()=>document.querySelector('.score-panel'));return {text:document.body.innerText,gauge:document.querySelector('.gauge-value').textContent,history:!!document.querySelector('.history-panel canvas'),errors}`)
    assert.ok(result.text.includes('已过期'));assert.ok(result.text.includes('已从当前评分中排除'))
    assert.ok(result.gauge.includes('—'));assert.equal(result.history,true);assert.deepEqual(result.errors,[])
  }finally{await page.evaluate('app?.unmount()').catch(()=>{});await page.close()}
})
