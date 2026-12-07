import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { randomUUID } from 'node:crypto'
import { browserSession } from './helpers/browserSession.mjs'
import { mountWorkspace } from './helpers/workspaceHarness.mjs'

let session
after(async () => { await session?.close() })
const options = { timeout: 60_000, skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER }

test('closing and reopening restores the selected Pine draft and the chosen layout with orange EMA 20 and EMA 60', options, async () => {
  session ??= await browserSession()
  let page = await session.page()
  const suffix = randomUUID(), ids = { script: 'memory-script-' + suffix, layout: 'memory-layout-' + suffix, other: 'memory-other-' + suffix }
  try {
    await mountWorkspace(page, { persistDocuments: true })
    const expected = await page.evaluate(`
      const { chartApi } = await import('/src/modules/chartWorkspace/api.ts');
      const { writeDraft } = await import('/src/modules/chartWorkspace/drafts.ts');
      if (!setup.documents.scripts.value.some(item => item.id === 'opentrading-v7-2'))
        await chartApi.save('scripts', 'opentrading-v7-2', { name: 'Original', data: { source: '//@version=6\\nindicator("Original")\\nplot(close)' }, expected_version: 0 });
      const script = await chartApi.save('scripts', input.script, { name: 'My indicator', data: { source: '//@version=6\\nindicator("Mine")\\nplot(close)' }, expected_version: 0 });
      setup.documents.scripts.value = await chartApi.documents('scripts');
      setup.documents.scriptId.value = script.id; await setup.documents.openScript();
      setup.documents.source.value += '\\n// Unsaved edit survives closing';
      await setup.documents.flushDraft(); await settle();
      const data = setup.layoutsController ? { state: setup.chart.snapshot(), ...setup.panels.snapshot() } : {};
      data.state.charts[0].indicators = { manifest: [], natives: ['ema'] };
      const other = await chartApi.save('layouts', input.other, { name: 'Another layout', data, expected_version: 0 });
      await chartApi.save('layouts', input.layout, { name: 'My layout', data, expected_version: 0 });
      // Legacy installations and an imported/deleted selection can have no valid pointer.
      await writeDraft('last-layout', 'no-longer-present');
      await setup.layoutsController.initialize(await chartApi.documents('layouts'));
      if (setup.layoutsController.layoutId.value !== input.layout) throw Error('Fixture did not select the newest layout');
      const handle = workspace.active.chart.indicators().find(item => item.nativeType === 'ema');
      renderer().openIndicatorSettings(handle.id); await settle();
      document.querySelector('.cw-ma-row [data-field=color]').click();
      document.querySelector('.cw-ma-row [data-color="#f5a623"]').click();
      document.querySelector('.cw-ma-add').click(); await settle();
      document.querySelectorAll('.vela-ind-dialog .vela-dialog-footer button')[2].click(); await settle();
      await waitFor(() => setup.layoutsController.saveStatus.value === 'saved');
      const saved = await chartApi.document('layouts', input.layout);
      if (saved.data.state.charts[0].indicators.natives[0].inputs.color !== '#f5a623') throw Error('EMA edit did not autosave');
      // A background edit to another layout must not decide what opens next time.
      await chartApi.save('layouts', other.id, { name: other.name, data: other.data, expected_version: other.version });
      setup.documents.source.value += '\\n// Last keystroke before leaving';
      return { script: script.id, source: setup.documents.source.value, layout: input.layout, inputs: handle.inputValues() };
    `, ids)
    // Navigate away immediately, while the editor's debounce is still pending.
    await page.navigate(session.origin + '/__tests__/blank')
    await page.close(); await session.restart(); page = await session.page()
    await mountWorkspace(page, { persistDocuments: true })
    const restored = await page.evaluate(`
      const handle = workspace.active.chart.indicators().find(item => item.nativeType === 'ema');
      await new Promise(resolve => setTimeout(resolve, 900));
      return { script: setup.documents.scriptId.value, source: setup.documents.source.value,
        layout: setup.layoutsController.layoutId.value, inputs: handle?.inputValues(), errors };
    `)
    assert.deepEqual(restored, { ...expected, errors: [] })
  } finally { await page.close() }
})

test('window drafts stay independent while a fresh window resumes the last edited draft', options, async () => {
  session ??= await browserSession()
  const context = await session.context(), first = await session.page(context), second = await session.page(context)
  let fresh
  const key = 'memory-window-' + randomUUID()
  const read = (page) => page.evaluate(`return (await import('/src/modules/chartWorkspace/drafts.ts')).readDraft(input, 'window');`, key)
  const write = (page, value) => page.evaluate(`await (await import('/src/modules/chartWorkspace/drafts.ts')).writeDraft(input.key, input.value, 'window');`, { key, value })
  try {
    await write(first, 'first')
    assert.equal(await read(second), 'first')
    await write(second, 'second')
    assert.equal(await read(first), 'first')
    // Reloading an older window only restores its own snapshot; it is not a new edit.
    await first.navigate(session.origin + '/__tests__/blank')
    assert.equal(await read(first), 'first')
    fresh = await session.page(context)
    assert.equal(await read(fresh), 'second')
  } finally { await first.close(); await second.close(); await fresh?.close() }
})
