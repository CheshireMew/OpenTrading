import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { browserSession } from './helpers/browserSession.mjs'

test('full-universe HTTP result persists in the browser and survives reopening', {
  timeout: 60_000,
  skip: process.env.OPENTRADING_TEST_COLLECT === '1' || !process.env.OPENTRADING_TEST_BROWSER,
}, async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const evidence = process.env.OPENTRADING_TEST_ARTIFACTS
  assert.ok(evidence, 'Use the task-owned test artifact directory')
  const backendRoot = path.join(evidence, 'screener-http')
  await mkdir(backendRoot, { recursive: true })
  const child = spawn(process.execPath, [path.join(root, 'scripts/run_backend_python.mjs'), '-m', 'test.fixtures.screener_http', '--root', backendRoot], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', REMOTE_DATA_SERVER_URL: '', LOG_FILE: '',
      RUNTIME_ROOT_DIR: backendRoot, DATABASE_URL: `sqlite:///${path.join(backendRoot, 'unused.sqlite3').replaceAll('\\', '/')}` },
  })
  let output = '', instance, page, origin
  child.stderr.on('data', data => { output += data })
  const exited = once(child, 'exit')
  try {
    origin = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Screener fixture startup timed out: ${output}`)), 20_000)
      child.stdout.on('data', data => {
        output += data
        const match = output.match(/SCREENER_READY=(http:\/\/127\.0\.0\.1:\d+)/)
        if (match) { clearTimeout(timer); resolve(match[1]) }
      })
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Screener fixture exited ${code}: ${output}`)) })
      child.once('error', error => { clearTimeout(timer); reject(error) })
    })
    instance = await browserSession({ proxy: { '/api/': { target: origin } }, preferProxy: true })
    const context = await instance.context()
    page = await instance.page(context)
    const saved = await page.evaluate(`
      const api = (await import('/src/modules/research/browserResearch.ts')).createBrowserResearchApi({});
      const screener = await api.createScreener({ name: 'Full universe', filters: { market: 'spot', minRsi: 70, limit: 1 } });
      const result = await api.runScreener(screener.id);
      return { id: result.id, parent: screener.id, symbols: result.resultItems.map(row => row.symbol) };
    `)
    assert.deepEqual(saved.symbols, ['C0500USDT'])
    await page.close()
    page = await instance.page(context)
    const reopened = await page.evaluate(`
      const api = (await import('/src/modules/research/browserResearch.ts')).createBrowserResearchApi({});
      const result = (await api.listScreenerRuns(input.parent)).items[0];
      return { id: result.id, symbols: result.resultItems.map(row => row.symbol) };
    `, saved)
    assert.deepEqual(reopened, { id: saved.id, symbols: saved.symbols })
  } finally {
    await page?.close()
    await instance?.close()
    if (origin) await fetch(`${origin}/__tests__/shutdown`, { method: 'POST', signal: AbortSignal.timeout(3000) }).catch(() => {})
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {})
        else child.kill()
      }
    }, 5000)
    try { await exited } finally { clearTimeout(timer) }
  }
})
