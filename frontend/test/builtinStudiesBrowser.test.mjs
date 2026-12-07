import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout: 60000, skip: !process.env.OPENTRADING_TEST_BROWSER || process.env.OPENTRADING_TEST_COLLECT === '1' }
async function pageAt() {
  session ??= await browserSession()
  return session.page(await session.context())
}

test('LazyBear VMA is searchable and renders through the real chart worker with Chinese settings', options, async () => {
  const page = await pageAt()
  try {
    assert.deepEqual(await mountWorkspace(page, { persistDocuments: true }), [])
    const scenario = async () => {
      const { builtinStudyDocument } = await import('/src/modules/chartWorkspace/builtinStudyDocuments.ts')
      const { chartCsv } = await import('/src/modules/chartWorkspace/chartExport.ts')
      const study = builtinStudyDocument('builtin-study:opentrading:vma-lb')
      setup.indicatorsOpen = true; await settle()
      const input = document.querySelector('.indicator-search input')
      input.value = 'VMA_LB'; input.dispatchEvent(new Event('input', { bubbles: true })); await settle()
      const matches = [...document.querySelectorAll('.indicator-name')], names = matches.map(button => button.textContent)
      if (matches.length !== 1) throw Error('Expected VMA search result: ' + names.join(';'))
      matches[0].click()
      await waitFor(() => !setup.execution.executing.value && workspace.active.chart.indicators().some(handle => handle.source === study.data.source))
      const handle = workspace.active.chart.indicators().find(handle => handle.source === study.data.source)
      await waitFor(() => workspace.active.chart.inspect().indicators.some(item => item.id === handle.id)); await settle()
      const rows = chartCsv(workspace.active).split('\r\n').filter(Boolean), headers = rows.shift().split(',')
      const column = headers.findIndex(name => name.includes('VMA')), values = rows.map(row => row.split(',')[column])
      renderer().openIndicatorSettings(handle.id); await settle()
      const localized = document.querySelector('.vela-ind-dialog').textContent
      const pricePane = workspace.active.chart.panes.list().find(pane => pane.kind === 'price').indicators.some(item => item.id === handle.id)
      const result = { names, values, localized, pricePane, errors: [...errors] }
      app.unmount(); return result
    }
    const result = await page.evaluate('return (' + scenario.toString() + ')()')
    assert.ok(result.names[0].includes('LazyBear'))
    assert.ok(result.values.length > 0 && result.values.slice(-100).every(value => value !== '' && Number(value) === 101))
    assert.ok(result.values.filter(value => value !== '').every(value => Number(value) === 101))
    assert.equal(result.pricePane, true)
    assert.match(result.localized, /VMA 周期/); assert.match(result.localized, /显示趋势方向/); assert.match(result.localized, /按趋势为 K 线着色/)
    assert.deepEqual(result.errors, [])
  } finally { await page.close() }
})

test('RCI and standard pivots run from the picker with Chinese settings and preserve the selected algorithm',options,async()=>{
  const page=await pageAt()
  try{
    assert.deepEqual(await mountWorkspace(page),[])
    const scenario=async()=>{
      const {chartApi}=await import('/src/modules/chartWorkspace/api.ts')
      const {builtinStudyDocument}=await import('/src/modules/chartWorkspace/builtinStudyDocuments.ts')
      const {chartCsv}=await import('/src/modules/chartWorkspace/chartExport.ts')
      const original=chartApi.bars
      chartApi.bars=async query=>{const result=await original(query);return {...result,bars:result.bars.map(bar=>{const offset=Math.sin(bar.time/3600000)*5;return {...bar,open:200+offset,high:203+offset,low:198+offset,close:201+offset}})}}
      await setup.chart.selectSymbol(catalog[1].id);await workspace.active.chart.historyComplete()
      const documents=['rci','pivot-points'].map(key=>builtinStudyDocument('builtin-study:opentrading:'+key))
      for(const document of documents)await setup.execution.addSavedScript(document)
      const handle=workspace.active.chart.indicators().find(item=>item.source===documents[1].data.source)
      const column=(csv,term)=>{const rows=csv.split('\r\n'),headers=rows.shift().split(','),index=headers.findIndex(name=>name.includes(term));return index<0?undefined:rows.at(-1).split(',')[index]}
      await waitFor(()=>{const value=column(chartCsv(workspace.active),'R4');return value!==undefined&&value!==''})
      const before=chartCsv(workspace.active),rci=column(before,'RCI'),outer=column(before,'R4')
      renderer().openIndicatorSettings(handle.id);await settle();const dialog=document.querySelector('.vela-ind-dialog'),localized=dialog.textContent
      const select=[...dialog.querySelectorAll('select')].find(node=>[...node.options].some(option=>option.value==='Traditional'))
      if(select){select.value='Fibonacci';select.dispatchEvent(new Event('change',{bubbles:true}))}
      else{
        const trigger=[...dialog.querySelectorAll('.vela-select-trigger')].find(node=>node.textContent.trim()==='传统')
        if(!trigger)throw Error('Missing localized pivot algorithm selector: '+localized)
        trigger.click();await waitFor(()=>[...document.querySelectorAll('.vela-select-item')].some(node=>node.textContent.trim()==='斐波那契'))
        ;[...document.querySelectorAll('.vela-select-item')].find(node=>node.textContent.trim()==='斐波那契').click()
      }
      await settle();dialog.querySelectorAll('.vela-dialog-footer button')[2].click();await settle()
      await waitFor(()=>handle.inputValues().pivotType==='Fibonacci'&&column(chartCsv(workspace.active),'R4')==='')
      return {rci,outer,after:column(chartCsv(workspace.active),'R4'),type:handle.inputValues().pivotType,localized,errors}
    }
    const result=await page.evaluate('return ('+scenario.toString()+')()')
    assert.ok(Number.isFinite(Number(result.rci))&&Math.abs(Number(result.rci))<=100&&result.rci!=='');assert.ok(Number.isFinite(Number(result.outer))&&result.outer!=='')
    assert.equal(result.after,'');assert.equal(result.type,'Fibonacci');assert.match(result.localized,/枢轴算法/);assert.match(result.localized,/锚定周期/);assert.match(result.localized,/动态计算/);assert.deepEqual(result.errors,[])
  }finally{await page.close()}
})

test('catalog searches Chinese and English, filters groups and favorites, and built-in source saves as a personal copy', options, async () => {
  const page = await pageAt()
  try {
    const scenario = async () => {
      const { createApp, h, ref, nextTick } = await import('/test/helpers/vuePage.ts')
      const i18n = (await import('/src/i18n/index.ts')).default
      const { default: Picker } = await import('/src/components/chartWorkspace/WorkspaceIndicatorPicker.vue')
      const { chartApi, browserWorkspaceDocuments } = await import('/src/modules/chartWorkspace/api.ts')
      const { createPineDocuments } = await import('/src/modules/chartWorkspace/pineDocuments.ts')
      const { BUILTIN_STUDIES } = await import('/src/modules/chartWorkspace/builtinStudies.mjs')
      await import('/src/style.css')
      i18n.global.locale.value = 'zh-CN'
      const scripts = await chartApi.documents('scripts'), favorites = ref([]), chosen = []
      const app = createApp({ render: () => h(Picker, { modelValue: true, scripts, favorites: favorites.value, busy: false,
        onFavorite: id => favorites.value = favorites.value.includes(id) ? favorites.value.filter(x => x !== id) : [...favorites.value, id],
        onEdit: id => chosen.push(id) }) }).use(i18n)
      app.mount('#app')
      const settle = async () => { await nextTick(); await new Promise(requestAnimationFrame) }
      const search = async query => { const input = document.querySelector('input[type=search]'); input.value = query; input.dispatchEvent(new Event('input', { bubbles: true })); await settle() }
      const tab = async name => { [...document.querySelectorAll('nav button')].find(x => x.textContent === name).click(); await settle() }
      try {
        await settle(); const total = document.querySelectorAll('.indicator-name').length
        await search('Ichimoku'); const en = [...document.querySelectorAll('.indicator-name')].map(x => x.textContent)
        await search('一目'); const zh = [...document.querySelectorAll('.indicator-name')].map(x => x.textContent)
        document.querySelector('.indicator-star').click(); await settle(); await search(''); await tab('收藏')
        const favorite = [...document.querySelectorAll('.indicator-name')].map(x => x.textContent)
        document.querySelector('.indicator-row .app-icon-button').click(); await settle()
        await tab('波动率'); const volatility = [...document.querySelectorAll('.indicator-name')].map(x => x.textContent)
        await tab('我的脚本'); const mineBefore = document.querySelectorAll('.indicator-name').length
        const id = chosen[0], errors = []
        const docs = createPineDocuments({ requestName: async () => 'My Ichimoku', openEditor() {}, onError: error => errors.push(String(error)) })
        await docs.initialize(scripts); docs.scriptId.value = id; await docs.openScript()
        const original = docs.source.value
        docs.source.value += '\n// local customization\n'
        const copy = await docs.saveScript(false)
        const blocked = []
        for (const operation of [() => chartApi.save('scripts', id, { name: 'Overwrite', data: { source: 'bad' }, expected_version: 1 }), () => chartApi.remove('scripts', id, 1), () => chartApi.document('scripts', id, 999)]) {
          try { await operation() } catch (error) { blocked.push(error.status) }
        }
        await browserWorkspaceDocuments.restore([{ kind: 'scripts', document: { id, version: 1, name: 'Imported override', readonly: false, updated_at: 0, data: { source: 'invalid' } } }])
        const loaded = await chartApi.document('scripts', id, 1), personal = await browserWorkspaceDocuments.snapshot()
        i18n.global.locale.value = 'en'; const english = (await chartApi.documents('scripts')).find(x => x.id === id).name
        const result = { total, en, zh, favorite, volatility, mineBefore, chosen, blocked, errors,
          builtins: scripts.filter(x => x.id.startsWith('builtin-study:')).length, personal: personal.filter(x => x.kind === 'scripts').map(x => x.document.id),
          copyId: copy?.id, copied: copy?.data.source.endsWith('// local customization\n'), immutable: loaded.data.source === original, english,
          expected: BUILTIN_STUDIES.length }
        docs.dispose(); return result
      } finally { app.unmount() }
    }
    const result = await page.evaluate('return (' + scenario.toString() + ')()')
    assert.equal(result.builtins, 44); assert.equal(result.total, 56)
    assert.deepEqual(result.en, result.zh); assert.ok(result.zh[0].includes('一目'))
    assert.deepEqual(result.favorite, result.zh); assert.equal(result.mineBefore, 0)
    assert.ok(result.volatility.some(x => x.includes('BBW'))); assert.ok(result.volatility.every(x => !x.includes('KAMA')))
    assert.deepEqual(result.blocked, [409, 409, 404]); assert.deepEqual(result.errors, [])
    assert.deepEqual(result.personal, [result.copyId]); assert.equal(result.copied, true); assert.equal(result.immutable, true)
    assert.equal(result.english, 'Ichimoku Cloud')
  } finally { await page.close() }
})

test('real chart workers add built-ins through the picker, edit localized settings, and restore templates and pinned layouts', options, async () => {
  const page = await pageAt()
  try {
    assert.deepEqual(await mountWorkspace(page, { persistDocuments: true }), [])
    const scenario = async () => {
      const { nextTick } = await import('/test/helpers/vuePage.ts')
      const { chartApi } = await import('/src/modules/chartWorkspace/api.ts')
      const { builtinStudyDocument } = await import('/src/modules/chartWorkspace/builtinStudyDocuments.ts')
      const { saveIndicatorTemplate, readIndicatorTemplates, applyIndicatorTemplate, captureTemplateStudies } = await import('/src/modules/chartWorkspace/indicatorTemplates.ts')
      const { chartCsv } = await import('/src/modules/chartWorkspace/chartExport.ts')
      const { normalizeTechnicalSpec } = await import('/src/modules/chartWorkspace/technicalConditions.mjs')
      const add = async key => {
        setup.indicatorsOpen = true; await settle()
        const input = document.querySelector('.indicator-search input'); input.value = key; input.dispatchEvent(new Event('input', { bubbles: true })); await settle()
        const button = [...document.querySelectorAll('.indicator-name')].find(x => x.textContent.includes(key.toUpperCase()))
        if (!button) throw Error('Missing indicator ' + key)
        if (key === 'wma') { button.parentElement.querySelector('.indicator-star').click(); await nextTick() }
        button.click(); await waitFor(() => !setup.execution.executing.value); await settle()
      }
      await add('wma')
      const source = builtinStudyDocument('builtin-study:opentrading:wma').data.source
      let handle = workspace.active.chart.indicators().find(x => x.source === source)
      if (!handle) throw Error('WMA did not reach the chart: ' + errors.join(';'))
      renderer().openIndicatorSettings(handle.id); await settle()
      const dialog = document.querySelector('.vela-ind-dialog'), localized = dialog.textContent.includes('周期')
      const length = dialog.querySelector('input[type=number]'); length.focus(); length.value = '7'; length.dispatchEvent(new Event('input', { bubbles: true })); length.blur()
      dialog.querySelectorAll('.vela-dialog-footer button')[2].click(); await settle()
      await waitFor(() => handle.inputValues().length === 7)
      await setup.execution.addSavedScript(builtinStudyDocument('builtin-study:opentrading:stoch'))
      handle.setVisible(false)
      await saveIndicatorTemplate('Built-in pair', workspace.active)
      const template = readIndicatorTemplates().find(x => x.name === 'Built-in pair')
      const beforePanes = workspace.active.chart.panes.list().map(x => ({ id: x.id, kind: x.kind }))
      await applyIndicatorTemplate(workspace.active, template, { changed() {}, failed: error => errors.push(String(error)) })
      const restored = captureTemplateStudies(workspace.active), wma = restored.find(x => x.source === source)
      const exporting = workspace.active.chart.indicators().find(x => x.source === source)
      await settle(); exporting.setVisible(true)
      try { await waitFor(() => workspace.active.chart.inspect().indicators.some(x => x.id === exporting.id)); await settle() }
      catch (error) { throw Error(String(error) + JSON.stringify({ visible: exporting.visible, inputs: exporting.inputValues(), errors, panes: beforePanes })) }
      const csv = chartCsv(workspace.active)
      exporting.setVisible(false)
      const snapshot = setup.chart.snapshot()
      const saved = await chartApi.save('layouts', 'builtin-layout', { name: 'Studies', data: { state: snapshot, favoriteIndicators: setup.favoriteIndicators }, expected_version: 0 })
      const pin = saved.data.state.charts.flatMap(x => x.ext?.['opentrading.pine'] ?? []).find(x => x.script === source)
      for (const study of restored) normalizeTechnicalSpec({ version: 1, kind: 'pine', timeframe: '1h', source: study.source, inputs: study.inputs, props: study.props })
      setup.chart.restore(saved.data)
      await waitFor(() => workspace.active.chart.indicators().some(x => x.source === source && x.inputValues().length === 7)); await settle()
      const after = workspace.active.chart.indicators().find(x => x.source === source)
      const result = { errors: [...errors], localized, length: wma.inputs.length, hidden: wma.hidden, count: restored.length,
        oscillatorPane: restored.find(x => x.source !== source).pane, csvHeader: csv.split('\r\n')[0], favorite: saved.data.favoriteIndicators,
        pin: { length: pin.inputs.length, hidden: pin.hidden }, restored: { length: after.inputValues().length, visible: after.visible },
        templatePanes: template.studies.map(x => ({ name: x.name, pane: x.pane, overlay: x.props.overlay })), beforePanes }
      app.unmount(); return result
    }
    const result = await page.evaluate('return (' + scenario.toString() + ')()')
    assert.deepEqual(result.errors, []); assert.equal(result.localized, true); assert.equal(result.length, 7)
    assert.equal(result.hidden, true); assert.equal(result.count, 2); assert.ok(result.oscillatorPane > 0, JSON.stringify(result))
    assert.ok(result.csvHeader.includes('Weighted Moving Average')); assert.ok(result.csvHeader.includes('%K'))
    assert.deepEqual(result.favorite, ['script:builtin-study:opentrading:wma'])
    assert.deepEqual(result.pin, { length: 7, hidden: true }); assert.deepEqual(result.restored, { length: 7, visible: false })
  } finally { await page.close() }
})
