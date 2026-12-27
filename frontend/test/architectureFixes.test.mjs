import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import { posix as path } from 'node:path'
import { createRequire } from 'node:module'
import ts from 'typescript'
import * as vue from 'vue'

const require = createRequire(import.meta.url)
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return {promise, resolve} }
const ref = value => ({value})
const compile = source => ts.transpileModule(source, {compilerOptions: {module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
function load(file, modules={}) {
  const exports = {}
  new Function('require','exports',compile(fs.readFileSync(new URL(file,import.meta.url),'utf8')))(id => id in modules ? modules[id] : require(id),exports)
  return exports
}
function actualFunction(name, state, file='../src/views/ChartWorkspace.vue') {
  const source = fs.readFileSync(new URL(file,import.meta.url),'utf8').match(/<script setup(?: lang="ts")?>([\s\S]*?)<\/script>/)[1]
  const ast = ts.createSourceFile('component.ts',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS)
  const node = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name.text === name ||
    ts.isVariableStatement(node) && node.declarationList.declarations.some(value => value.name.getText(ast) === name))
  return new Function('state',`with(state){${compile(node.getText(ast))};return ${name}}`)(state)
}
const market={toBaseSymbol:value=>String(value).split('/')[0].toUpperCase(),isIndexSymbol:()=>false,readCashSymbolPrices:()=>({USD:1,USDT:1})}

function asyncPage(kind, api, isIndexSymbol = () => false) {
  let unmount
  const page = load(`../src/modules/tools/use${kind}Page.ts`, {
    vue: { ...vue, onMounted() {}, onActivated() {}, onBeforeUnmount: fn => { unmount = fn } },
    '@/theme/palette.mjs': { DARK_PALETTE: {} }, '@/composables/useTheme': { useTheme: () => ({ theme: vue.ref('light') }) },
    'vue-i18n': { useI18n: () => ({ t: key => key, locale: vue.ref('zh-CN') }) }, 'vue-router': { useRoute: () => ({ query: {} }) },
    '@/composables/pageSnapshot': { PAGE_SNAPSHOT_KEYS: {}, createPersistentPageSnapshot: (_key, _normalize, fallback) => ({ initial: fallback }) },
    '@/modules/market': { ensureSymbolCatalogLoaded: async () => {}, isIndexSymbol },
    '@/composables/useRequestError': { useRequestError: () => ({ error: vue.ref(''), setError() {}, clearError() {} }) },
    '@/composables/useUserPreferences': { useUserPreferences: () => ({ timezone: vue.ref('UTC'), setTimezone() {} }) },
    '@/composables/useMoney': { useMoney: () => ({ displayCurrency: vue.ref('USD'), fromDisplayAmount: value => value === '' ? null : Number(value), formatDisplayNumber: Number }) },
    './pageSnapshots': { createEmptyCompareSnapshot: () => ({ config: { symbolA: 'BTC', symbolB: 'ETH', days: 30, timeframe: '1d' } }),
      createEmptyDcaSnapshot: () => ({config:{symbol:'BTC',amount:100,start_date:'',investment_time:'12:00',timezone:'UTC',strategy:'standard',strategy_params:{}}}), normalizeDcaConfig: value => ({...value}) },
    './useDcaMarketContext': { createEmptyMarketData: () => ({}), useDcaMarketContext: () => ({ marketData: {}, fetchMarketIndicators: async () => {} }) },
    './useDcaCharts': { useDcaCharts: () => ({ renderCharts() {} }) },
    '@/utils/localDate': { localIsoDateDaysAgo: () => '2020-01-01', todayLocalIsoDate: () => '2026-11-14' },
    './api': { toolsApi: api },
  })[`use${kind}Page`]()
  page.ready.value = true
  return { page, unmount: () => unmount() }
}

for (const kind of ['Compare', 'Dca']) for (const action of ['change', 'unmount']) test(`${kind} ${kind === 'Dca' && action === 'change' ? 'keeps the submitted calculation after editing inputs' : 'ignores responses after ' + action}`, async () => {
  const pending = deferred()
  let requestSignal
  const request = (_body, signal) => { requestSignal = signal; return pending.promise }
  const { page, unmount } = asyncPage(kind, { comparePairs: request, runSimulation: request })
  const running = kind === 'Compare' ? page.fetchComparisonData() : page.runSimulation()
  await Promise.resolve(); await Promise.resolve()
  if (action === 'unmount') unmount()
  else if (kind === 'Compare') page.config.symbolA = 'SOL'
  else page.config.amount = 200
  const keepSubmitted = kind === 'Dca' && action === 'change'
  assert.equal(requestSignal.aborted, !keepSubmitted)
  pending.resolve({ data_a: [{ close: 1 }], data_b: [{ close: 2 }], ratio_ohlc: [{ close: 0.5 }], history: [{ price: 1 }] })
  await running
  assert.equal(kind === 'Compare' ? page.hasData.value : Boolean(page.result.value), keepSubmitted)
  if (keepSubmitted) {
    assert.equal(page.resultContext.value.amount, 100)
    assert.equal(page.config.amount, 200)
  }
  assert.equal(page.loading.value, false)
  unmount()
})

test('clearing a DCA amount cannot submit the previous budget', async () => {
  let submitted = false
  const { page, unmount } = asyncPage('Dca', { runSimulation: async () => { submitted = true } })
  assert.equal(page.canRunSimulation.value, true)
  page.displayAmount.value = ''
  assert.equal(page.canRunSimulation.value, false)
  await page.runSimulation()
  assert.equal(submitted, false)
  unmount()
})

test('index comparison normalizes its period before starting a cancellable request', async () => {
  let requested
  const { page, unmount } = asyncPage('Compare', { comparePairs: async (body, signal) => {
    requested = { body, signal }
    return { data_a: [{ close: 1 }], data_b: [{ close: 2 }], ratio_ohlc: [{ close: .5 }] }
  } }, symbol => symbol === 'US_SP500')
  page.config.symbolA = 'US_SP500'; page.config.timeframe = '1h'
  await page.fetchComparisonData()
  assert.equal(requested.body.timeframe, '1d')
  assert.equal(requested.signal.aborted, false)
  assert.equal(page.hasData.value, true)
  unmount()
})

test('chart, paper and alert runtime dependencies stay acyclic and independent of workspace UI', () => {
  const root = new URL('../src/modules/', import.meta.url)
  const areas = ['chartData', 'paper', 'personal', 'research', 'chartWorkspace']
  const files = new Set(areas.flatMap(area =>
    fs.readdirSync(new URL(area + '/', root), { recursive: true })
      .filter(name => /\.(?:ts|mjs)$/.test(name) && !name.endsWith('.d.ts'))
      .map(name => area + '/' + name.replaceAll('\\', '/'))))
  const done = new Set(), stack = []
  function visit(file) {
    if (done.has(file)) return
    assert.ok(!stack.includes(file), [...stack, file].join(' -> '))
    stack.push(file)
    const tree = ts.createSourceFile(file, fs.readFileSync(new URL(file, root), 'utf8'), ts.ScriptTarget.Latest)
    function follow(specifier) {
      if (!specifier || !(specifier.startsWith('.') || specifier.startsWith('@/modules/'))) return
      const name = specifier.startsWith('.') ? path.join(path.dirname(file), specifier) : specifier.slice(10)
      const target = [name, name + '.ts', name + '/index.ts'].find(key => files.has(key))
      if (!target) return
      if (!file.startsWith('chartWorkspace/')) {
        assert.ok(!target.startsWith('chartWorkspace/'), file + ' -> ' + target)
      }
      visit(target)
    }
    function inspect(node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const clause = node.importClause
        if (clause?.isTypeOnly || node.isTypeOnly) return
        const elements = clause?.namedBindings?.elements ?? node.exportClause?.elements
        if (!clause?.name && elements?.length && elements.every(item => item.isTypeOnly)) return
        follow(node.moduleSpecifier?.text)
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        follow(node.arguments[0]?.text)
      }
      ts.forEachChild(node, inspect)
    }
    inspect(tree)
    stack.pop()
    done.add(file)
  }
  for (const file of files) visit(file)
})
