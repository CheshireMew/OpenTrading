import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

test('workspace panels, layout links, settings and themes stay consistent across active charts', {
  timeout: 60_000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  const session = await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  try {
    await page.viewport(1440, 900)
    const initial = await page.evaluate(`
      const { createApp, nextTick, createRouter, createMemoryHistory } = await import('/test/helpers/vuePage.ts');
      const i18n = (await import('/src/i18n/index.ts')).default; i18n.global.locale.value = 'zh-CN';
      window.theme = (await import('/src/composables/useTheme.ts')).useTheme().theme; theme.value = 'dark';
      await import('/src/style.css');
      const { chartApi } = await import('/src/modules/chartWorkspace/api.ts');
      window.catalog = ['BTC', 'ETH'].map((coin, index) => ({
        id: 'binance:spot:' + coin + 'USDT', symbol: coin + 'USDT', name: coin + '/USDT', exchange: 'binance', market: 'spot',
        currency: 'USDT', timezone: 'Etc/UTC', session: '24x7', metadata: { mintick: 0.01, basecurrency: coin },
        timeframes: ['1m','5m','15m','30m','1h','4h','1d','1w','1M'],
      }));
      chartApi.symbols = async () => catalog;
      chartApi.documents = async kind => kind === 'watchlists' ? [{ id: 'default', version: 1, name: '我的自选', data: { symbols: catalog.map(s => s.id) } }] : [];
      chartApi.save = async (kind, id, body) => ({ id, version: (body.expected_version ?? 0) + 1, name: body.name, data: body.data });
      chartApi.quotes = async ids => ids.map(id => ({ id, price: id.includes('ETH') ? 205 : 105, change: 1, change_pct: 1, updated_at: new Date().toISOString() }));
      chartApi.bars = async query => {
        const step = { '1m':60000, '5m':300000, '15m':900000, '30m':1800000, '1h':3600000, '4h':14400000, '1d':86400000, '1w':604800000, '1M':2592000000 }[query.timeframe];
        const end = Math.floor(Number(query.end ?? Date.now()) / step) * step, count = Number(query.limit ?? 1000), base = query.symbol.includes('ETH') ? 200 : 100;
        return { symbol: catalog.find(s => s.id === query.symbol), timeframe: query.timeframe, source: 'fixture',
          bars: Array.from({ length: count }, (_, index) => ({ time: end - (count - index) * step, closeTime: end - (count - index - 1) * step,
            open: base + index % 10, high: base + 12, low: base - 2, close: base + 1 + index % 10, volume: 20, closed: true })) };
      };
      window.errors = []; window.addEventListener('error', event => errors.push(event.message));
      document.querySelector('#app').style.cssText = 'height:100dvh;width:100vw';
      const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] });
      await router.push('/'); await router.isReady();
      window.app = createApp((await import('/src/views/ChartWorkspace.vue')).default).use(i18n).use(router);
      app.config.errorHandler = error => errors.push(String(error));
      window.vm = app.mount('#app');
      window.waitFor = async check => { const end = performance.now() + 6000; while (!check()) { if (performance.now() > end) throw Error('Workspace UI did not settle: ' + check); await new Promise(resolve => setTimeout(resolve, 20)); } };
      window.settle = async () => { await nextTick(); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); };
      await waitFor(() => vm.$.setupState.workspace && !document.querySelector('.cw-loading'));
      window.setup = vm.$.setupState; window.workspace = setup.workspace;
      setup.chart.pause(); setup.alertsController.pause(); setup.listsController.pause();
      await waitFor(() => workspace.active.chart.getVisibleRange()); await settle();
      return { tabs: document.querySelectorAll('.cw-sidebar [role=tab]').length,
        watchlist: document.querySelector('.cw-sidebar .watch-header select').selectedOptions[0].textContent,
        directWatchlist: !!document.querySelector('.cw-sidebar > .watch-panel.watch-embedded'),
        nativePanelButtons: document.querySelectorAll('.cw-native-tools .vela-widget-panels button').length,
        oldSettings: !!document.querySelector('.cw-header .cw-sync'), sync: workspace.sync.state(), errors };
    `)
    assert.equal(initial.tabs, 0)
    assert.equal(initial.watchlist, '我的自选')
    assert.equal(initial.directWatchlist, true)
    assert.equal(initial.oldSettings, false)
    assert.equal(initial.nativePanelButtons, 0)
    assert.equal(!!initial.sync.viewport, false)
    assert.equal(!!initial.sync.timeframe, false)
    assert.equal(!!initial.sync.symbol, false)
    assert.equal(initial.sync.crosshair, true)
    assert.deepEqual(initial.errors, [])

    const panels = await page.evaluate(`
      const first = workspace.active;
      window.ema = first.chart.addNativeIndicator('ema');
      const rows = [...document.querySelectorAll('.cw-sidebar .watch-symbol')].map(button => button.lastElementChild.textContent.trim());
      await setup.chart.setLayout('2h');
      const second = workspace.cells()[1]; workspace.setActiveCell(second.id);
      await setup.chart.selectSymbol(catalog[1].id); await waitFor(() => second.chart.getVisibleRange()); await settle();
      const selected = () => document.querySelector('.cw-sidebar .watch-symbol[aria-pressed=true]').lastElementChild.textContent.trim();
      const secondSelection = selected();
      workspace.setActiveCell(first.id); await settle();
      const firstSelection = selected(), saved = setup.panels.snapshot();
      for (const rightTab of ['news', 'economic', 'objects', 'dataWindow']) {
        const legacy = setup.chart.snapshot(); legacy.panels = { open: rightTab, pinned: ['objects', 'dataWindow'] };
        setup.chart.restore({ state: legacy }); setup.panels.restore({ ...saved, rightTab, state: legacy }); await settle();
      }
      workspace.active.chart.renderer.applyConfig({marks:{groups:{news:true,'news-notifications':true,economic:true}}});
      const removedEventDetails={nodes:document.querySelectorAll('.cw-sidebar-tabs,.cw-market-events,.cw-news-toast').length,cells:workspace.cells().map(cell=>({id:cell.id,marks:cell.chart.marks.all().map(mark=>mark.id),groups:cell.chart.marks.groups().map(group=>group.id)}))};
      const removedEvents = !removedEventDetails.nodes && removedEventDetails.cells.every(cell => !cell.marks.length && !cell.groups.length);
      const retiredPanels = document.querySelectorAll('.cw-sidebar [role=tab],.cw-sidebar .vela-ot,.cw-sidebar .vela-dw').length;
      const duplicateDock = !!document.querySelector('.cw-chart .vela-panel:not([hidden])');
      const restoredPanel = workspace.getState().panels?.open;
      const cleared = setup.chart.snapshot(); cleared.panels = { ...cleared.panels, open: undefined, pinned: [] }; setup.chart.restore({ state: cleared }); await settle();
      document.querySelector('.cw-sidebar .watch-close').click(); await settle();
      const closed = getComputedStyle(document.querySelector('.cw-sidebar')).display === 'none';
      setup.panels.restore({ ...saved, rightOpen: false, state: { panels: { open: 'objects' } } }); await settle();
      const remainsClosed = getComputedStyle(document.querySelector('.cw-sidebar')).display === 'none';
      document.querySelector('.cw-header .cw-sidebar-toggle').click(); await settle();
      return { rows, secondSelection, firstSelection, savedTab: Object.hasOwn(saved, 'rightTab'), retiredPanels, removedEvents, removedEventDetails, duplicateDock, restoredPanel, closed, remainsClosed,
        reopened: getComputedStyle(document.querySelector('.cw-sidebar')).display !== 'none', errors };
    `)
    assert.deepEqual(panels.rows, ['BTCUSDT', 'ETHUSDT'])
    assert.equal(panels.secondSelection, 'ETHUSDT')
    assert.equal(panels.firstSelection, 'BTCUSDT')
    assert.equal(panels.savedTab, false)
    assert.equal(panels.retiredPanels, 0)
    assert.equal(panels.removedEvents, true,JSON.stringify(panels.removedEventDetails))
    assert.equal(panels.duplicateDock, true)
    assert.equal(panels.restoredPanel, 'dataWindow')
    assert.equal(panels.closed, true)
    assert.equal(panels.remainsClosed, true)
    assert.equal(panels.reopened, true)
    assert.deepEqual(panels.errors, [])

    const layout = await page.evaluate(`
      const menu = document.querySelector('.cw-layout'); menu.open = true; await settle();
      const defaultLinks = Object.fromEntries([...menu.querySelectorAll('[data-sync]')].map(input => [input.dataset.sync, input.checked]));
      menu.querySelector('[data-sync=timeframe]').click(); await settle();
      const cells = workspace.cells(); workspace.setActiveCell(cells[0].id);
      await setup.chart.setPeriod('15'); await settle(); const linked = cells.map(cell => cell.timeframe);
      menu.querySelector('[data-sync=timeframe]').click(); await settle();
      await setup.chart.setPeriod('240'); await settle(); const independent = cells.map(cell => cell.timeframe);
      const saved = setup.chart.snapshot(); setup.chart.setSync('timeframe', true); setup.chart.restore({ state: saved }); await settle();
      const restoredIndependent = !workspace.sync.get('timeframe');
      menu.querySelector('input[value="1"]').click(); await waitFor(() => setup.layout === '1'); await settle();
      const singleHasSync = !!menu.querySelector('.cw-layout-sync');
      menu.querySelector('input[value="4"]').click(); await waitFor(() => workspace.cells().length === 4); await settle(); menu.open = false;
      return { defaultLinks, linked, independent, restoredIndependent, singleHasSync, errors };
    `)
    assert.deepEqual(layout.defaultLinks, { crosshair: true, viewport: false, symbol: false, timeframe: false, drawings: false })
    assert.deepEqual(layout.linked, ['15', '15'])
    assert.deepEqual(layout.independent, ['240', '15'])
    assert.equal(layout.restoredIndependent, true)
    assert.equal(layout.singleHasSync, false)
    assert.deepEqual(layout.errors, [])

    const settings = await page.evaluate(`
      document.querySelector('.vela-bb-settings').click(); await settle();
      const dialog = document.querySelector('.vela-dialog--settings');
      const section = label => [...dialog.querySelectorAll('.vela-sd-tab')].find(button => button.textContent === label).click();
      const choose = async (row, label) => {
        row.querySelector('.vela-select-trigger').click(); await settle();
        [...document.querySelectorAll('.vela-select-item')].find(item => item.textContent.trim() === label).click(); await settle();
      };
      section('高级'); await settle();
      const historyRow = [...dialog.querySelectorAll('.vela-sd-row')].find(row => row.textContent.includes('历史根数'));
      const priorDepths = workspace.cells().map(cell => cell.chart.market.bars);
      await choose(historyRow, '5000'); await waitFor(() => workspace.active.chart.market.bars === 5000);
      const depths = workspace.cells().map(cell => cell.chart.market.bars);
      section('坐标轴与线条'); await settle();
      await choose(dialog.querySelector('[data-sd-id="scales.price-scale.mode"]'), '对数');
      const logarithmic = workspace.cells().map(cell => !!cell.chart.renderer.get('logScale'));
      dialog.querySelector('.vela-dialog-close').click(); await waitFor(() => !document.querySelector('.vela-dialog--settings')); await settle();
      return { priorDepths, depths, logarithmic, errors };
    `)
    assert.equal(settings.depths[0], 5000)
    assert.deepEqual(settings.depths.slice(1), settings.priorDepths.slice(1))
    assert.deepEqual(settings.logarithmic, [true, false, false, false])
    assert.deepEqual(settings.errors, [])

    const themes = await page.evaluate(`
      const { WorkspaceRenderer } = await import('/src/modules/chartWorkspace/chartPresentation.ts');
      window.openMA = async () => {
        const chart = workspace.active.chart, handle = chart.indicators().find(item => item.nativeType === 'ema');
        const renderer = WorkspaceRenderer.forHost(workspace.active.host);
        try { await waitFor(() => { renderer.openIndicatorSettings(handle.id); return !!document.querySelector('.vela-ind-dialog .cw-ma-settings'); }); }
        catch (error) { throw Error(String(error) + JSON.stringify({ handle: { id: handle.id, type: handle.nativeType }, dialog: document.querySelector('.vela-ind-dialog')?.textContent, errors })); }
        await settle();
      };
      const rgb = value => (value.match(/[\\d.]+/g) ?? []).slice(0, 3).map(Number);
      const luminance = value => rgb(value).map(channel => { const s = channel / 255; return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4; }).reduce((sum, channel, i) => sum + channel * [.2126,.7152,.0722][i], 0);
      const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + .05) / (Math.min(luminance(a), luminance(b)) + .05);
      window.inspectMA = () => {
        const dialog = document.querySelector('.vela-ind-dialog'), panelStyle = getComputedStyle(dialog);
        const fields = [...dialog.querySelectorAll('.cw-ma-settings input:not([type=color]), .cw-ma-settings select, .cw-ma-add')].map(field => {
          const style = getComputedStyle(field); return { color: style.color, background: style.backgroundColor, contrast: contrast(style.color, style.backgroundColor) };
        });
        const label = getComputedStyle(dialog.querySelector('.cw-ma-head'));
        const floating = getComputedStyle(document.querySelector('.cw-trading-controls'));
        return { fields, labelContrast: contrast(label.color, panelStyle.backgroundColor),
          floatingContrast: contrast(floating.color, floating.backgroundColor), floatingBackground: floating.backgroundColor,
          width: dialog.offsetWidth, height: dialog.offsetHeight };
      };
      const modes = [];
      for (const appMode of ['light', 'dark']) {
        theme.value = appMode; await settle();
        for (const plot of ['#000000', '#ffffff']) {
          workspace.active.chart.renderer.applyConfig({ layout: { background: plot } }); await settle();
          await openMA(); modes.push({ appMode, plot, ...inspectMA() });
          workspace.active.chart.renderer.closeDialogs(); await waitFor(() => !document.querySelector('.vela-ind-dialog')); await settle();
        }
      }
      theme.value = 'light'; await settle();
      const firstId = workspace.cells()[0].id; workspace.setActiveCell(firstId);
      workspace.active.chart.renderer.applyConfig({ layout: { background: '#000000' }, candles: { upColor: '#35a7ff' } });
      const saved = setup.chart.snapshot();
      await setup.chart.setLayout('1'); await setup.chart.setLayout('4'); await settle();
      const afterLayout = workspace.cells().find(cell => cell.id === firstId).chart.renderer.getConfig();
      workspace.setActiveCell(firstId); workspace.active.chart.renderer.applyConfig({ layout: { background: '#ffffff' } });
      setup.chart.restore({ state: saved }); await settle();
      const afterRestore = workspace.active.chart.renderer.getConfig();
      await openMA();
      return { modes, afterLayout: afterLayout.layout.background, afterRestore: afterRestore.layout.background,
        candleColor: afterRestore.candles.upColor, restored: inspectMA(), errors };
    `)
    for (const mode of [...themes.modes, themes.restored]) {
      assert.ok(mode.fields.every(field => field.contrast >= 4.5), JSON.stringify(mode))
      assert.ok(mode.labelContrast >= 4.5, JSON.stringify(mode))
      assert.ok(mode.floatingContrast >= 4.5, JSON.stringify(mode))
      assert.ok(mode.width <= 480, JSON.stringify(mode))
      assert.ok(mode.height < 440, JSON.stringify(mode))
    }
    assert.equal(themes.afterLayout, '#000000')
    assert.equal(themes.afterRestore, '#000000')
    assert.equal(themes.candleColor, '#35a7ff')
    assert.deepEqual(themes.errors, [])
    if (process.env.OPENTRADING_TEST_ARTIFACTS) {
      await mkdir(process.env.OPENTRADING_TEST_ARTIFACTS, { recursive: true })
      await page.evaluate('await new Promise(resolve => setTimeout(resolve, 200))')
      await writeFile(process.env.OPENTRADING_TEST_ARTIFACTS + '/light-ui-dark-chart.png', await page.screenshot())
    }
    await page.evaluate(`workspace.active.chart.renderer.closeDialogs(); await settle();`)

    if (process.env.OPENTRADING_TEST_ARTIFACTS) {
      await mkdir(process.env.OPENTRADING_TEST_ARTIFACTS, { recursive: true })
      await page.evaluate(`await settle();`)
      await writeFile(process.env.OPENTRADING_TEST_ARTIFACTS + '/workspace-desktop.png', await page.screenshot())
    }
    await page.viewport(390, 760)
    const compact = await page.evaluate(`
      await settle();
      const sidebar = document.querySelector('.cw-sidebar'), initiallyClosed = getComputedStyle(sidebar).display === 'none';
      document.querySelector('.cw-header .cw-sidebar-toggle').click(); await settle();
      const bounds = sidebar.getBoundingClientRect(), role = sidebar.getAttribute('role');
      theme.value = 'light'; await settle();
      const themeColor = getComputedStyle(sidebar).getPropertyValue('--ui-panel').trim();
      const header = sidebar.querySelector('.watch-header');
      const views = sidebar.querySelector('.cw-sidebar-views');
      const directHeader = Math.abs(header.getBoundingClientRect().top - (views?.getBoundingClientRect().bottom ?? bounds.top)) < 1;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await settle();
      return { initiallyClosed, left: bounds.left, right: bounds.right, role, themeColor, directHeader,
        closed: getComputedStyle(sidebar).display === 'none', inert: document.querySelector('.cw-center').inert, errors };
    `)
    assert.equal(compact.initiallyClosed, true)
    assert.ok(compact.left >= 0 && compact.right <= 390)
    assert.equal(compact.role, 'dialog')
    assert.equal(compact.directHeader, true)
    assert.ok(compact.themeColor)
    assert.equal(compact.closed, true)
    assert.equal(compact.inert, false)
    assert.deepEqual(compact.errors, [])
    await page.evaluate('app.unmount(); await settle()')
  } finally { await page.close(); await session.close() }
})

test('workspace header stays on one row and its chart-style menu remains visible when the toolbar scrolls', {
  timeout: 60_000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  const session = await browserSession({ publicSite: false })
  const page = await session.page(await session.context())
  try {
    await page.viewport(1760, 900)
    assert.deepEqual(await mountWorkspace(page), [])
    for (const width of [1760, 1440, 390]) {
      await page.viewport(width, 900)
      const result = await page.evaluate(`
        await settle();
        const header=document.querySelector('.cw-header');
        const groups=[...header.children].map(node=>node.getBoundingClientRect()).filter(rect=>rect.width&&rect.height);
        const rows=new Set(groups.map(rect=>Math.round(rect.top+rect.height/2))).size;
        const trigger=header.querySelector('.vela-widget-style');
        trigger.scrollIntoView({block:'nearest',inline:'nearest'});await settle();
        trigger.click();
        const menu=document.getElementById(trigger.getAttribute('aria-controls'));
        // Exercise reopening a genuinely scrollable list on every machine.
        if(input===390)menu.style.maxHeight='180px';
        await waitFor(()=>menu.dataset.state==='open');await settle();
        const exposed=node=>{const rect=node.getBoundingClientRect();return node.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2))};
        const items=[...menu.querySelectorAll('.vela-menu-item')];
        await waitFor(()=>exposed(items[0])&&exposed(items[1]));
        const first=exposed(items[0]),second=exposed(items[1]);
        menu.scrollTop=menu.scrollHeight;await settle();const last=exposed(items.at(-1));
        const overflow=menu.scrollHeight>menu.clientHeight;
        trigger.click();await waitFor(()=>menu.dataset.state==='closed');
        trigger.click();await waitFor(()=>menu.dataset.state==='open');await settle();
        const reopenedFirst=exposed(items[0]),reopenedSecond=exposed(items[1]);
        const bounds=menu.getBoundingClientRect();
        const inside=bounds.left>=0&&bounds.right<=innerWidth&&bounds.top>=0&&bounds.bottom<=innerHeight;
        menu.querySelector('[data-vei-id="line"]').click();await waitFor(()=>workspace.getState().charts.find(cell=>cell.id===workspace.active.id).priceStyle==='line');
        trigger.click();await waitFor(()=>menu.dataset.state==='open');await settle();
        menu.querySelector('[data-vei-id="candles"]').click();await waitFor(()=>workspace.getState().charts.find(cell=>cell.id===workspace.active.id).priceStyle==='candles');
        trigger.click();await waitFor(()=>menu.dataset.state==='open');await settle();
        menu.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        await waitFor(()=>menu.dataset.state==='closed');await settle();
        const escaped=!menu.parentElement.matches(':popover-open');
        trigger.click();await waitFor(()=>menu.dataset.state==='open');await settle();
        setup.chart.pause(true);await waitFor(()=>menu.dataset.state==='closed');await settle();
        const paused=!menu.parentElement.matches(':popover-open');
        const tools=header.querySelector('.cw-header-scroll');
        return {rows,height:header.getBoundingClientRect().height,scrollable:tools.scrollWidth>tools.clientWidth,first,second,last,overflow,reopenedFirst,reopenedSecond,inside,escaped,paused,errors};
      `, width)
      assert.equal(result.rows, 1, JSON.stringify({ width, ...result }))
      assert.ok(result.height <= 50, JSON.stringify({ width, ...result }))
      assert.equal(result.first && result.second && result.last && result.inside, true, JSON.stringify({ width, ...result }))
      assert.equal(result.reopenedFirst && result.reopenedSecond, true, JSON.stringify({ width, ...result }))
      assert.equal(result.escaped && result.paused, true)
      if (width === 390) { assert.equal(result.scrollable, true); assert.equal(result.overflow, true) }
      assert.deepEqual(result.errors, [])
    }
    await page.evaluate('app.unmount();await settle()')
  } finally { await page.close(); await session.close() }
})
