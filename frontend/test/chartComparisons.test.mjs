import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import test, { after } from 'node:test'
import ts from 'typescript'
import { browserSession } from './helpers/browserSession.mjs'

const bar = (time, close) => ({ time, open: close, high: close, low: close, close, closeTime: time + 1, closed: true })
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
function fixture(load = async () => ({ bars: [bar(1, 1000), bar(2, 1100), bar(3, 1300)] })) {
  let descriptor
  const modules = {
    vue: { shallowRef: value => ({ value }) },
    '@luxalgo/vela/plugin': { registerNativeIndicator: value => { descriptor = value } },
    './provider': { fromVela: id => id.replace(/^(?:opentrading|replay\d*):/, ''), timeframes: { '60': '1h', D: '1d' } },
    './replayModel': { periodEnd: time => time + 1 },
    './api': { chartApi: { bars: load, replayBars: load } },
  }
  const exports = {}
  const source = readFileSync(new URL('../src/modules/chartWorkspace/comparisonSeries.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  new Function('require', 'exports', code)(name => { assert.ok(name in modules, name); return modules[name] }, exports)
  const outputs = [], subscriptions = new Map()
  const data = { providerInstance: () => ({ subscribe(symbol, timeframe, callback) {
    const key = symbol + ':' + timeframe
    subscriptions.set(key, callback)
    return () => subscriptions.delete(key)
  } }) }
  let main = [bar(1, 100), bar(2, 120), bar(3, 110)]
  const context = { id: 'test', symbol: 'opentrading:BTC', timeframe: '60', live: true, data,
    bars: () => main, emit: output => outputs.push(output), setStatus() {} }
  const instance = descriptor.create()
  const start = () => instance.start(context, { symbol: 'ETH', name: 'ETH', color: '#3786ff' })
  return { ...exports, context, instance, start, outputs, subscriptions, setMain: value => { main = value } }
}

test('comparison normalization aligns timestamps, preserves gaps, and rebases against the visible main candle', () => {
  const { comparisonPoints } = fixture()
  const main = [bar(1, 100), bar(2, 120), bar(3, 110), bar(4, 115)]
  const other = [bar(1, 1000), bar(2, 1100), bar(4, 1400), bar(5, 9999)]
  assert.deepEqual(comparisonPoints(main, other).points.map(point => point.value === null ? null : Math.round(point.value)), [100, 110, null, 140])
  const moved = comparisonPoints(main, other, 2.5)
  assert.equal(moved.points[1].value, 120)
  assert.ok(Math.abs(moved.points[3].value - 1400 / 1100 * 120) < 1e-10)
  assert.ok(Math.abs(moved.change - (1400 / 1100 - 1) * 100) < 1e-10)
  assert.equal(moved.price, 1400, 'a future secondary candle never leaks into the current readout')
  assert.deepEqual(comparisonPoints(main, [bar(2, 0), bar(3, NaN)]).points.map(point => point.value), [null, null, null, null])
  assert.deepEqual(comparisonPoints([], []).points, [])
})

test('default comparison colors remain distinct after the initial palette is used', () => {
  const { nextComparisonColor } = fixture(), colors = []
  for (let index = 0; index < 30; index++) colors.push(nextComparisonColor(colors))
  assert.equal(new Set(colors).size, 30)
  assert.ok(colors.every(color => /^#[\da-f]{6}$/.test(color)))
})

test('comparison lines update independently, change color without reloading, and release live subscriptions when hidden', async () => {
  const requests = []
  const f = fixture(async query => { requests.push(query); return { bars: [bar(1, 1000), bar(2, 1100), bar(3, 1300)] } })
  f.start(); await settle()
  assert.equal(requests.length, 1)
  assert.equal(f.subscriptions.size, 1)
  assert.equal(f.outputs.at(-1).series[0].points[2].value, 130)
  f.subscriptions.get('ETH:60')(bar(3, 1500))
  assert.equal(f.outputs.at(-1).series[0].points[2].value, 150)
  f.instance.setInputs({ color: '#ff8800' }); f.instance.onViewport({ from: 2, to: 4 }); await settle()
  assert.equal(requests.length, 1)
  assert.equal(f.outputs.at(-1).series[0].style.color, '#ff8800')
  assert.ok(Math.abs(f.outputs.at(-1).series[0].points[2].value - 1500 / 1100 * 120) < 1e-10)
  f.instance.suspend(); assert.equal(f.subscriptions.size, 0)
  f.instance.resume(); await settle(); assert.equal(f.subscriptions.size, 1)
  f.instance.stop(); assert.equal(f.subscriptions.size, 0)
  assert.deepEqual(f.comparisonRuntime(f.context.data).state.value, {})
})

test('hiding cancels in-flight history, stale replies cannot repaint, and a failed line can retry', async () => {
  const pending = [], f = fixture((query, signal) => new Promise((resolve, reject) => pending.push({ query, signal, resolve, reject })))
  f.start(); await settle(); assert.equal(pending.length, 1)
  f.instance.suspend(); assert.equal(pending[0].signal.aborted, true)
  pending[0].resolve({ bars: [bar(1, 9999)] }); await settle()
  assert.ok(f.outputs.every(output => output.series.every(series => series.points.every(point => point.value === null))))
  f.instance.resume(); await settle(); pending[1].reject(new Error('temporary feed error')); await settle()
  assert.equal(f.comparisonRuntime(f.context.data).state.value.test.status, 'error')
  f.comparisonRuntime(f.context.data).actions.get('test').refresh(); await settle()
  pending[2].resolve({ bars: [bar(1, 1000), bar(2, 1100), bar(3, 1300)] }); await settle()
  assert.equal(f.comparisonRuntime(f.context.data).state.value.test.status, 'ready')
  f.instance.stop()
})

test('history expansion fills older candles without duplicating data or overriding newer live ticks', async () => {
  let request = 0, finish
  const f = fixture(async query => {
    request++
    if (request === 1) return { bars: [bar(2, 1100), bar(3, 1300)] }
    if (query.start === 1) return { bars: [bar(1, 1000)] }
    return new Promise(resolve => { finish = resolve })
  })
  f.setMain([bar(2, 120), bar(3, 110)]); f.start(); await settle()
  f.setMain([bar(1, 100), bar(2, 120), bar(3, 110)]); f.instance.onBars(); await settle()
  assert.equal(request, 2)
  assert.deepEqual(f.outputs.at(-1).series[0].points.map(point => Math.round(point.value)), [100, 110, 130])
  f.setMain([bar(1, 100), bar(2, 120), bar(3, 110), bar(4, 125)]); f.instance.onBars(); await settle()
  f.subscriptions.get('ETH:60')(bar(4, 1600)); finish({ bars: [bar(4, 1400)] }); await settle()
  assert.equal(f.outputs.at(-1).series[0].points[3].value, 160)
  f.instance.stop()
})

test('replay comparisons request the matching timeframe and never open a live subscription', async () => {
  const requests = [], f = fixture(async query => { requests.push(query); return { bars: [bar(1, 1000), bar(2, 1100), bar(3, 1300), bar(4, 9999)] } })
  f.context.symbol = 'replay1:BTC'; f.context.timeframe = 'D'; f.start(); await settle()
  assert.equal(requests[0].timeframe, '1d'); assert.equal(requests[0].end, 4)
  assert.equal(f.subscriptions.size, 0)
  assert.equal(f.comparisonRuntime(f.context.data).state.value.test.price, 1300)
  f.instance.stop()
})

test('a partially formed replay candle cannot expose the secondary symbol final close', async () => {
  const requests = [], f = fixture(async query => { requests.push(query); return { bars: [bar(1, 1000), bar(2, 1100), bar(3, 9999)] } })
  f.context.symbol = 'replay1:BTC'
  f.setMain([bar(1, 100), bar(2, 120), { ...bar(3, 110), closed: false }])
  f.comparisonRuntime(f.context.data).replayTime = () => 3
  f.start(); await settle()
  assert.equal(requests[0].end, 3)
  assert.equal(f.outputs.at(-1).series[0].points[2].value, null)
  assert.equal(f.comparisonRuntime(f.context.data).state.value.test.price, 1100)
  f.instance.stop()
})

let browser
after(async () => { await browser?.close() })
const browserOptions = { timeout: 60_000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER }

test('multiple symbols paint on one chart with independent controls, themes, layouts and restored preferences', browserOptions, async () => {
  browser ??= await browserSession()
  const start = Date.UTC(2026, 10, 1), step = 3600_000
  const info = symbol => ({ id: 'binance:spot:' + symbol + 'USDT', symbol: symbol + 'USDT', name: symbol + '/USDT', exchange: 'binance', market: 'spot',
    currency: 'USDT', timezone: 'UTC', session: '24x7', timeframes: ['1h', '4h', '1d'], metadata: {} })
  const symbols = ['BTC', 'ETH', 'SOL'].map(info)
  const requests = []
  browser.respond('/api/v1/chart-workspace/bars', req => {
    const query = Object.fromEntries(new URL(req.url, browser.origin).searchParams)
    requests.push(query)
    const multiplier = query.symbol.includes('ETH') ? 2000 : 100
    const rows = Array.from({ length: 80 }, (_, i) => ({ ...bar(start + i * step, multiplier * (1 + .02 * Math.sin(i / 4) + i * (multiplier === 2000 ? .0008 : -.0004))), closed: true, closeTime: start + (i + 1) * step - 1 }))
      .filter(row => row.time >= Number(query.start) && row.time <= Number(query.end)).slice(0, Number(query.limit))
    return { symbol: symbols.find(item => item.id === query.symbol), timeframe: query.timeframe, bars: rows }
  })
  const page = await browser.page(await browser.context())
  try {
    await page.viewport(1200, 850)
    const result = await page.evaluate(`
      const {VelaWorkspace}=await import('/test/helpers/nativeIndicatorsPage.ts');
      const {createApp,h,shallowRef,ref,nextTick}=await import('/test/helpers/vuePage.ts');
      const {createWorkspaceComparisons}=await import('/src/modules/chartWorkspace/workspaceComparisons.ts');
      const {WorkspaceRenderer,chartTheme}=await import('/src/modules/chartWorkspace/chartPresentation.ts');
      const {COMPARISON_TYPE,comparisonRuntime}=await import('/src/modules/chartWorkspace/comparisonSeries.ts');
      const {default:Comparisons}=await import('/src/components/chartWorkspace/WorkspaceComparisons.vue');
      const theme=(await import('/src/composables/useTheme.ts')).useTheme().theme;theme.value='dark';
      const i18n=(await import('/src/i18n/index.ts')).default;i18n.global.locale.value='zh-CN';
      await import('/src/style.css');await import('/src/views/ChartWorkspace.vue');
      const shell=document.createElement('section');shell.className='chart-workspace cw-dark';shell.style.cssText='width:1100px;height:740px';document.querySelector('#app').append(shell);
      const toolbar=document.createElement('header');toolbar.className='cw-header';shell.append(toolbar);
      const host=document.createElement('div');host.className='cw-chart';host.style.height='680px';shell.append(host);
      const bars=Array.from({length:80},(_,i)=>{const close=60000*(1+.014*Math.sin(i/6)+i*.0003);return {time:input.start+i*input.step,open:close-30,high:close+60,low:close-65,close,volume:10};});
      const workspace=shallowRef(),symbols=ref(input.symbols),activeCell=ref('c1'),errors=[];
      const controller=createWorkspaceComparisons({workspace,symbols,dirty(){},onError:error=>errors.push(String(error))});
      const provider={listSymbols:async()=>input.symbols.map(item=>({ticker:item.id,description:item.name})),getSymbolInfo:async ticker=>({ticker,tickerid:'opentrading:'+ticker,timezone:'UTC',session:'24x7'}),getBars:async(_symbol,_tf,range)=>bars.filter(bar=>(range.from===undefined||bar.time>=range.from)&&(range.to===undefined||bar.time<=range.to)).slice(-(range.limit??bars.length)),subscribe:()=>()=>{}};
      const w=new VelaWorkspace(host,{layout:'1',symbol:input.symbols[0].id.replace(/^/,'opentrading:'),timeframe:'60',data:bars,live:false,volume:false,watermark:false,persist:false,animations:{intro:false,zoom:false,pan:false,autoscale:false},providers:{opentrading:()=>provider},renderer:WorkspaceRenderer,theme:chartTheme('dark')});
      workspace.value=w;await w.active.chart.ready();const initialChart=w.active.chart;
      initialChart.renderer.applyConfig({priceScale:{mode:'price',log:true},animations:{zoom:false,pan:false,autoscale:false}});
      const app=createApp({setup:()=>()=>h(Comparisons,{controller,activeCell:activeCell.value})});app.mount(toolbar);
      const off=w.on('cell:active',()=>activeCell.value=w.active.id);
      const wait=async test=>{const end=performance.now()+7000;while(!test()){if(performance.now()>end){const runtime=comparisonRuntime(w.active.chart.data);throw Error('Comparison did not settle: '+JSON.stringify({items:controller.activeItems.value,paused:runtime.paused,actions:[...runtime.actions.keys()],market:w.active.chart.market,totals:w.active.chart.inspect().totals}));}await new Promise(r=>setTimeout(r,20));}await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));};
      const find=id=>w.cells().find(cell=>cell.id==='c1').chart.indicators().find(item=>item.nativeType===COMPARISON_TYPE&&item.inputValues().symbol===id);
      try{
        const empty=JSON.parse(JSON.stringify(w.getState()));
        controller.add(input.symbols[1].id);controller.add(input.symbols[2].id);controller.add(input.symbols[1].id);controller.add(input.symbols[0].id);
        await wait(()=>controller.activeItems.value.length===2&&controller.activeItems.value.every(item=>item.status==='ready'));
        const colors=controller.activeItems.value.map(item=>item.color),scale=initialChart.renderer.getConfig().priceScale;
        let anchor=0;const from=initialChart.getVisibleRange().from;while(anchor+1<bars.length&&bars[anchor+1].time<=from)anchor++;
        const normalized=controller.activeItems.value.every(item=>{const rate=item.symbol.includes('ETH')?.0008:-.0004;const value=i=>1+.02*Math.sin(i/4)+i*rate;return Math.abs(item.change-(value(79)/value(anchor)-1)*100)<1e-8;});
        const legendRows=host.querySelectorAll('.cw-comparison-legend .comparison-row').length;
        const legendBox=host.querySelector('.cw-comparison-legend');
        const readableLegend=legendBox.scrollWidth===legendBox.clientWidth&&[...legendBox.querySelectorAll('button')].every(button=>button.getBoundingClientRect().right<=legendBox.getBoundingClientRect().right);
        const renderer=WorkspaceRenderer.forHost(w.active.host),image=renderer.screenshotCanvas(),pixels=image.getContext('2d').getImageData(0,0,image.width,image.height).data;
        const painted=colors.map(color=>{const rgb=[1,3,5].map(index=>parseInt(color.slice(index,index+2),16));let count=0;for(let i=0;i<pixels.length;i+=4)if(rgb.every((value,j)=>Math.abs(pixels[i+j]-value)<6))count++;return count;});
        const eth=find(input.symbols[1].id),sol=find(input.symbols[2].id);
        const row=host.querySelector('[data-comparison-symbol="'+input.symbols[1].id+'"]');row.querySelector('button[aria-label^="隐藏"]').click();await nextTick();
        const hidden=!eth.visible&&sol.visible;
        controller.edit('c1',sol.id,'color','#ff8800');
        const saved=JSON.parse(JSON.stringify(w.getState()));
        w.applyState(empty);await nextTick();w.applyState(saved);
        await wait(()=>controller.activeItems.value.length===2&&controller.activeItems.value.find(item=>item.symbol===input.symbols[2].id)?.status==='ready');
        const restored=controller.activeItems.value.map(item=>({symbol:item.symbol,visible:item.visible,color:item.color}));
        const appearances=[];
        for(const mode of ['light','dark']){
          theme.value=mode;shell.classList.toggle('cw-dark',mode==='dark');w.setTheme(chartTheme(mode));await nextTick();
          toolbar.querySelector('summary').click();
          const menu=toolbar.querySelector('.cw-comparison-menu'),row=menu.querySelector('.comparison-row');
          const legend=host.querySelector('.cw-comparison-legend');
          await wait(()=>menu.matches(':popover-open')&&getComputedStyle(menu).backgroundColor===getComputedStyle(toolbar).backgroundColor
            &&getComputedStyle(legend).getPropertyValue('--vela-bg').trim().toLowerCase()===chartTheme(mode).background.toLowerCase());
          const bg=getComputedStyle(menu).backgroundColor,fg=getComputedStyle(row).color;
          appearances.push({mode,bg,fg,legendBg:getComputedStyle(legend).backgroundColor,legendFg:getComputedStyle(legend.querySelector('.comparison-row')).color,overflow:menu.scrollWidth>menu.clientWidth});
          toolbar.querySelector('summary').click();
        }
        // Make the final screenshot representative: both comparison lines visible.
        const ethRestored=find(input.symbols[1].id);controller.edit('c1',ethRestored.id,'toggle');await wait(()=>controller.activeItems.value.every(item=>item.status==='ready'));
        window.comparisonEvidence={w,controller,shell};
        const firstItems=controller.activeItems.value.map(item=>item.symbol);
        w.setLayout('2h');const second=w.cells().find(cell=>cell.id!=='c1');w.setActiveCell(second.id);await second.chart.ready();
        const secondInitiallyEmpty=controller.activeItems.value.length===0;controller.add(input.symbols[2].id);await wait(()=>controller.activeItems.value.length===1&&controller.activeItems.value[0].status==='ready');
        await second.chart.setMarket({timeframe:'240'});await wait(()=>controller.activeItems.value[0]?.status==='ready');
        w.setActiveCell('c1');await nextTick();const independent=JSON.stringify(firstItems)===JSON.stringify(controller.activeItems.value.map(item=>item.symbol))&&w.active.chart.market.timeframe==='60'&&second.chart.market.timeframe==='240';
        w.setLayout('1');await nextTick();w.setLayout('2h');await nextTick();const pooled=w.cells().find(cell=>cell.id===second.id).chart.indicators().filter(item=>item.nativeType===COMPARISON_TYPE).length;
        w.setActiveCell('c1');w.setLayout('1');await nextTick();
        controller.setPaused(true);controller.setPaused(false);await wait(()=>controller.activeItems.value.every(item=>item.status==='ready'));
        for(const item of [...controller.activeItems.value])controller.edit('c1',item.id,'remove');await nextTick();
        const finalScale=w.active.chart.renderer.getConfig().priceScale;
        const cleared=host.querySelectorAll('.cw-comparison-legend').length===0;
        w.applyState(saved);await wait(()=>controller.activeItems.value.length===2&&controller.activeItems.value.find(item=>item.symbol===input.symbols[2].id)?.status==='ready');
        controller.edit('c1',find(input.symbols[1].id).id,'toggle');await wait(()=>controller.activeItems.value.every(item=>item.status==='ready'));
        return {colors,scale:{mode:scale.mode,log:scale.log},normalized,painted,legendRows,readableLegend,hidden,restored,appearances,secondInitiallyEmpty,independent,pooled,cleared,finalScale:{mode:finalScale.mode,log:finalScale.log},errors};
      }catch(error){controller.dispose();off();app.unmount();w.destroy();shell.remove();throw error;}
    `, { symbols, start, step })
    if (process.env.OPENTRADING_TEST_ARTIFACTS) writeFileSync(process.env.OPENTRADING_TEST_ARTIFACTS + '/comparisons-dark.png', await page.screenshot())
    assert.equal(new Set(result.colors).size, 2, JSON.stringify(result))
    assert.ok(result.painted.every(count => count > 10), JSON.stringify(result))
    assert.deepEqual(result.scale, { mode: 'percent', log: false })
    assert.equal(result.normalized, true, JSON.stringify(result))
    assert.equal(result.legendRows, 2); assert.equal(result.readableLegend, true); assert.equal(result.hidden, true)
    assert.deepEqual(result.restored, [
      { symbol: symbols[1].id, visible: false, color: result.colors[0] },
      { symbol: symbols[2].id, visible: true, color: '#ff8800' },
    ])
    assert.equal(result.secondInitiallyEmpty, true); assert.equal(result.independent, true); assert.equal(result.pooled, 1)
    assert.equal(result.cleared, true); assert.deepEqual(result.finalScale, { mode: 'price', log: true })
    assert.deepEqual(result.errors, [])
    for (const item of result.appearances) {
      assert.notEqual(item.bg, item.fg, JSON.stringify(item)); assert.notEqual(item.legendBg, item.legendFg, JSON.stringify(item)); assert.equal(item.overflow, false)
    }
    assert.notEqual(result.appearances[0].bg, result.appearances[1].bg, JSON.stringify(result.appearances))
    assert.ok(requests.length > 0)
    assert.ok(requests.some(query => query.timeframe === '4h'))
  } finally { await page.close() }
})
