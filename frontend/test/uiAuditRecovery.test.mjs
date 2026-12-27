import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'
import ts from 'typescript'
import * as vue from 'vue'

const require = createRequire(import.meta.url)
function load(path, modules = {}) {
  const content = fs.readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  const code = ts.transpileModule(content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  new Function('require', 'exports', code)(id => modules[id] ?? (id === 'vue' ? vue : id === '@/composables/rememberPreferences' ? { rememberPreferences: () => () => {} } : require(id)), exports)
  return exports
}
const requestBundle = buildSync({ entryPoints: [new URL('../src/api/request.ts', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')], bundle: true, platform: 'node', format: 'cjs', write: false }).outputFiles[0].text
const requestModule = { exports: {} }
new Function('require', 'module', 'exports', requestBundle)(require, requestModule, requestModule.exports)
const requestErrors = load('composables/useRequestError.ts', { '@/api/request': requestModule.exports })
const utcDates = load('utils/utcDate.ts')
const quoteExpiry = load('modules/market/useQuoteExpiry.ts', { '@/utils/utcDate': utcDates })
const { render } = vue.createRenderer({ createElement: () => ({}), createText: () => ({}), createComment: () => ({}), insert() {}, remove() {}, patchProp() {}, setText() {}, setElementText() {}, parentNode: () => null, nextSibling: () => null })
const settle = async () => { for (let i = 0; i < 12; i++) await vue.nextTick() }
const mount = factory => {
  let state
  const host = {}
  render(vue.h({ setup() { state = factory(); return () => null } }), host)
  return { get state() { return state }, unmount: () => render(null, host) }
}
const deferred = () => { let resolve, reject; const promise = new Promise((ok, fail) => { resolve = ok; reject = fail }); return { promise, resolve, reject } }

test('shared symbol selection replaces a fast catalog preview with completed exchange listings', async () => {
  const preview = deferred(), calls = []
  const catalog = load('modules/market/symbolCatalog.ts', { './api': { marketCatalogApi: {
    getSymbols(wait) { calls.push(wait); return wait ? Promise.resolve([{ symbol: 'QQQB/USDT', asset_class: 'crypto' }]) : preview.promise },
  } } })
  const first = catalog.ensureSymbolCatalogLoaded()
  const completed = catalog.ensureSymbolCatalogLoaded(true)
  const shared = catalog.ensureSymbolCatalogLoaded(true)
  preview.resolve([{ symbol: 'BTC/USDT', asset_class: 'crypto' }])
  await Promise.all([first, completed, shared])
  assert.deepEqual(calls, [false, true])
  assert.ok(catalog.findSymbolCatalogItem('QQQB'))
  await catalog.ensureSymbolCatalogLoaded()
  assert.deepEqual(calls, [false, true])
})

for (const complete of [false, true]) test(`asset observation respects index session coverage: ${complete}`, async () => {
  const instrument = { id: 'index:US_SP500', symbol: 'US_SP500', market: 'index', timeframes: ['1d'] }
  const { useAssetObservation } = load('modules/market/useAssetObservation.ts', {
    'vue-i18n': { useI18n: () => ({ t: key => key }) },
    '@/api/request': { apiGet: async () => ({ source: 'test', coverage: { complete }, data: [
      { timestamp: Date.UTC(2026, 0, 1), open: 100, high: 110, low: 90, close: 105, volume: 1 },
    ] }) },
    '@/composables/useRequestError': requestErrors,
    '@/modules/chartWorkspace/api': { chartApi: { symbols: async () => [instrument] } },
    '@/utils/storage': { getLocalStorage: () => ({ getItem: () => instrument.id }) },
    './symbolCatalog': { useSymbolCatalog: () => ({}) },
    './assetObservation': load('modules/market/assetObservation.ts'),
  })
  const page = mount(useAssetObservation)
  await page.state.load()
  await settle()
  assert.equal(page.state.data.value.incomplete, !complete)
  assert.equal(page.state.error.value, '')
  page.unmount()
})

test('asset observation loads discovered listings, keeps them across a racing refresh and restores a saved external listing', async () => {
  const base = { id: 'yahoo:stock:BASE', symbol: 'BASE', name: 'Base', market: 'stock', exchange: 'NASDAQ', timeframes: ['1d'] }
  const remote = { ...base, id: 'yahoo:stock:REMOTE', symbol: 'REMOTE', name: 'Remote' }
  const refresh = deferred(), calls = [], history = []
  let saved = base.id, refreshing = false
  const api = {
    symbols: async (id, options) => {
      calls.push([id, options?.waitForRefresh])
      if (id === remote.id) return [base, remote]
      return refreshing ? refresh.promise : [base]
    },
    bars: async query => { history.push(query.symbol); return { symbol: query.symbol === remote.id ? remote : base, source: 'fixture', bars: [
      { time: Date.UTC(2026, 0, 1), open: 100, high: 110, low: 90, close: 105, volume: 1 },
    ] } },
  }
  const { useAssetObservation } = load('modules/market/useAssetObservation.ts', {
    'vue-i18n': { useI18n: () => ({ t: key => key }) }, '@/api/request': {},
    '@/composables/useRequestError': requestErrors, '@/modules/chartWorkspace/api': { chartApi: api },
    '@/utils/storage': { getLocalStorage: () => ({ getItem: key => key === 'opentrading:asset-observation-symbol' ? saved : null, setItem: (_key, value) => { saved = value } }) },
    './symbolCatalog': { useSymbolCatalog: () => ({}) }, './assetObservation': load('modules/market/assetObservation.ts'),
  })
  let page = mount(useAssetObservation)
  try {
    await page.state.load(); await settle()
    refreshing = true
    const updating = page.state.refreshSymbols()
    page.state.registerSymbols([remote]); page.state.selectSymbol(remote.id); await settle()
    assert.equal(page.state.data.value.instrument.id, remote.id)
    assert.equal(page.state.error.value, '')
    refresh.resolve([base]); await updating
    assert.ok(page.state.symbols.value.some(item => item.id === remote.id))
    assert.ok(calls.some(([id, wait]) => id === undefined && wait === true))
    page.unmount(); refreshing = false
    page = mount(useAssetObservation); await page.state.load(); await settle()
    assert.equal(page.state.activeSymbolId.value, remote.id)
    assert.equal(page.state.data.value.instrument.id, remote.id)
    assert.ok(calls.some(([id]) => id === remote.id))
    assert.equal(history.at(-1), remote.id)
    assert.equal(page.state.error.value, '')
  } finally { page.unmount() }
})

test('a late external-symbol resolution cannot replace a newer asset observation selection', async () => {
  const base = { id: 'yahoo:stock:BASE', symbol: 'BASE', market: 'stock', exchange: 'NASDAQ', timeframes: ['1d'] }
  const remote = { ...base, id: 'yahoo:stock:REMOTE', symbol: 'REMOTE' }
  const resolving = deferred(), requested = []
  const { useAssetObservation } = load('modules/market/useAssetObservation.ts', {
    'vue-i18n': { useI18n: () => ({ t: key => key }) }, '@/api/request': {},
    '@/composables/useRequestError': requestErrors,
    '@/modules/chartWorkspace/api': { chartApi: {
      symbols: async id => { requested.push(id); return id ? resolving.promise : [base] },
      bars: async () => ({ symbol: base, source: 'fixture', bars: [{ time: Date.UTC(2026, 0, 1), open: 1, high: 2, low: 1, close: 2 }] }),
    } },
    '@/utils/storage': { getLocalStorage: () => ({ getItem: () => base.id, setItem() {} }) },
    './symbolCatalog': { useSymbolCatalog: () => ({}) }, './assetObservation': load('modules/market/assetObservation.ts'),
  })
  const page = mount(useAssetObservation)
  try {
    await page.state.load(); await settle()
    page.state.selectSymbol(remote.id); await settle()
    assert.ok(requested.includes(remote.id))
    page.state.selectSymbol(base.id); await settle()
    resolving.resolve([base, remote]); await settle()
    assert.equal(page.state.activeSymbolId.value, base.id)
    assert.equal(page.state.data.value.instrument.id, base.id)
    assert.equal(page.state.loading.value, false)
    assert.equal(page.state.error.value, '')
  } finally { page.unmount() }
})

test('a stored transport error follows language changes and is cleared after recovery', () => {
  const locale = vue.ref('zh')
  const errors = requestErrors.useRequestError(key => locale.value + ':' + key)
  errors.setError(new SyntaxError("Expected property name or '}' in JSON at position 1 (line 1 column 2)"), 'retry')
  assert.equal(errors.error.value, 'zh:retry')
  locale.value = 'en'
  assert.equal(errors.error.value, 'en:retry')
  errors.clearError()
  assert.equal(errors.error.value, '')
})

test('Web3 rankings share active reads, ignore stale responses after A-B-A and stop at disposal', async () => {
  const { useRankRequest } = load('modules/market/useRankRequest.ts')
  const chainId = vue.ref('A'), loading = vue.ref(false), errorKey = vue.ref('')
  const pending = [], updates = []
  const mounted = mount(() => useRankRequest({
    chainId, loading, errorKey,
    fetch() { const read = deferred(); pending.push(read); return read.promise },
    apply(value, chain) { updates.push([value, chain]) },
    failure: () => 'failed',
  }))
  const fetch = mounted.state
  const first = fetch()
  assert.equal(fetch(), first)
  chainId.value = 'B'
  const middle = fetch()
  chainId.value = 'A'
  const last = fetch()
  pending[0].resolve('old'); pending[1].reject(new Error('stale'))
  await Promise.all([first, middle])
  assert.equal(loading.value, true)
  assert.equal(errorKey.value, '')
  pending[2].resolve('new')
  await last
  assert.equal(loading.value, false)
  const late = fetch()
  mounted.unmount()
  pending[3].resolve('late')
  await late
  assert.deepEqual(updates, [['new', 'A']])
})

test('Web3 details publish successful sources before a slow audit fails and recover on retry', async () => {
  const audit = deferred()
  let detailCalls = 0, legacyChartCalls = 0
  const api = { getBinanceWeb3TokenDynamic: async () => { detailCalls++; return { price: 12 } },
    getBinanceWeb3TokenAudit: () => audit.promise,
    getBinanceWeb3TokenKline: async () => { legacyChartCalls++; return { items: [] } } }
  const { useWeb3HeatRankPanel } = load('modules/market/useWeb3HeatRankPanel.ts', {
    './useRankRequest': load('modules/market/useRankRequest.ts'),
    './boardSort': load('modules/market/boardSort.ts'),
    'vue-i18n': { useI18n: () => ({ t: (key, values) => key + (values?.sources ? ':' + values.sources : '') }) },
    './api': { binanceWeb3Api: api }, './web3MarketShared': {},
    './web3MarketWarmSnapshot': { web3HeatRankWarmSnapshot: { read() {}, write() {} } },
  })
  const mounted = mount(() => useWeb3HeatRankPanel(vue.ref('56'))), state = mounted.state
  state.openWeb3Token({ chain_id: '56', contract_address: '0xA', platform: 'bsc' })
  await settle()
  assert.equal(state.web3Dynamic.value.price, 12)
  assert.equal(state.web3DetailLoading.value, true)
  state.web3KlineInterval.value = '1h'
  await settle()
  assert.equal(detailCalls, 1)
  assert.equal(legacyChartCalls, 0)
  audit.reject(new Error('audit only unavailable'))
  await settle()
  assert.equal(state.web3DetailLoading.value, false)
  assert.match(state.web3DetailError.value, /tokenDetailPartialFailed.*detailSources.audit/)
  api.getBinanceWeb3TokenAudit = async () => ({ status: 'verified' })
  await state.retryWeb3TokenDetail()
  assert.equal(state.web3Audit.value.status, 'verified')
  assert.equal(state.web3DetailError.value, '')
  mounted.unmount()
})

test('Web3 old token responses and disposed detail requests cannot replace the selected token', async () => {
  const old = deferred(), late = deferred()
  const { useWeb3HeatRankPanel } = load('modules/market/useWeb3HeatRankPanel.ts', {
    './useRankRequest': load('modules/market/useRankRequest.ts'),
    './boardSort': load('modules/market/boardSort.ts'),
    'vue-i18n': { useI18n: () => ({ t: key => key }) },
    './api': { binanceWeb3Api: {
      getBinanceWeb3TokenDynamic: args => args.contract_address === 'A' ? old.promise : args.contract_address === 'C' ? late.promise : Promise.resolve({ token: 'B' }),
      getBinanceWeb3TokenAudit: async () => ({}), getBinanceWeb3TokenKline: async () => ({ items: [] }),
    } }, './web3MarketShared': {}, './web3MarketWarmSnapshot': { web3HeatRankWarmSnapshot: { read() {}, write() {} } },
  })
  const mounted = mount(() => useWeb3HeatRankPanel(vue.ref('56'))), state = mounted.state
  const token = address => ({ chain_id: '56', contract_address: address, platform: 'bsc' })
  state.openWeb3Token(token('A')); state.openWeb3Token(token('B'))
  await settle(); old.resolve({ token: 'A' }); await settle()
  assert.equal(state.web3Dynamic.value.token, 'B')
  state.openWeb3Token(token('C')); await settle(); mounted.unmount()
  late.resolve({ token: 'C' }); await settle()
  assert.equal(state.web3Dynamic.value, null)
})

test('liquidity failures give localized recovery and retain the last successful data', async () => {
  const locale = vue.ref('zh')
  const { useSignalResource } = load('modules/market/signalLab.ts', {
    '@/api/request': requestModule.exports, '@/composables/useRequestError': requestErrors,
    '@/i18n': { default: { global: { t: key => locale.value + ':' + key } } },
  })
  const mounted = mount(useSignalResource), state = mounted.state
  await state.load(async () => ({ value: 1 }))
  await state.load(async () => { throw new requestModule.exports.ApiRequestError('Request failed with status code 503', { status: 503 }) })
  assert.deepEqual(state.data.value, { value: 1 })
  assert.equal(state.error.value, 'zh:signalLab.readFailed')
  locale.value = 'en'
  assert.equal(state.error.value, 'en:signalLab.readFailed')
  await state.load(async () => ({ value: 2 }))
  assert.equal(state.error.value, '')
  mounted.unmount()
})

test('local input guidance keeps its translation key until it is displayed', () => {
  const locale = vue.ref('zh')
  const errors = requestErrors.useRequestError(key => locale.value + ':' + key)
  errors.setError(new requestErrors.LocalizedRequestError('invalidParameters'), 'retry')
  assert.equal(errors.error.value, 'zh:invalidParameters')
  locale.value = 'en'
  assert.equal(errors.error.value, 'en:invalidParameters')
})

const storage = {
  PAGE_SNAPSHOT_KEYS: { compare: 'compare', dca: 'dca' },
  createPersistentPageSnapshot: (_key, _normalize, initial) => ({ initial, hasStoredData: false, bind: () => () => {} }),
  isRecord: v => v && typeof v === 'object' && !Array.isArray(v),
  readNumber: (v, fallback) => typeof v === 'number' ? v : fallback,
  readString: (v, fallback) => typeof v === 'string' ? v : fallback,
}
const snapshots = load('modules/tools/pageSnapshots.ts', { '@/composables/pageSnapshot': storage })
const contract = {
  compare_defaults: { symbol_a: 'BTC', symbol_b: 'ETH', days: 30, timeframe: '1d' },
  dca_defaults: { symbol: 'BTC/USDT', amount: 100, start_date: '', investment_time: '00:00', timezone: 'Asia/Shanghai', strategy: 'standard' },
  dca_strategies: ['standard'], dca_multiplier_default: 1, dca_max_days: 3650,
}

test('DCA preserves saved dollar budgets across index native currencies and display currency changes', async () => {
  const selected = symbol => ({ symbol, asset_class: 'index', pricing_currency: symbol === 'CN_CSI300' ? 'CNY' : symbol === 'HK_HSI' ? 'HKD' : 'USD' })
  const rates = vue.ref({ USD: 1, CNY: 7, HKD: 8 })
  const displayCurrency = vue.ref('USD')
  const { useMoney } = load('composables/useMoney.ts', {
    './useUserPreferences': { useUserPreferences: () => ({ displayCurrency }) },
    '@/modules/system': { currencyRates: rates, resolveCurrencyAlias: value => value === 'USDT' ? 'USD' : value,
      readCurrencyMeta: code => ({ code, locale: 'en-US', fraction_digits: 2 }), supportedCurrencies: vue.ref([]) },
    '@/utils/number': load('utils/number.ts'),
  })
  const sent = [], saved = { ...snapshots.createDefaultDcaConfig(contract), symbol: 'CN_CSI300', amount: 100 }
  const mounted = mount(load('modules/tools/useDcaPage.ts', {
    'vue-i18n': { useI18n: () => ({ t: key => key, locale: vue.ref('en') }) },
    '@/composables/pageSnapshot': { ...storage, createPersistentPageSnapshot: () => ({ initial: { config: saved }, hasStoredData: true, bind: () => () => {} }) },
    '@/modules/market': { ensureSymbolCatalogLoaded: async () => {}, isIndexSymbol: () => true, findSymbolCatalogItem: selected },
    '@/composables/useTheme': { useTheme: () => ({ theme: vue.ref('light') }) },
    '@/composables/useUserPreferences': { useUserPreferences: () => ({ timezone: vue.ref('UTC'), setTimezone() {} }) },
    '@/composables/useMoney': { useMoney }, '@/composables/useRequestError': requestErrors,
    './pageSnapshots': snapshots,
    './api': { toolsApi: { getContract: async () => contract, runSimulation: async body => { sent.push(body); return { history: [], pricing_currency: 'USD' } } } },
    './useDcaMarketContext': { createEmptyMarketData: () => ({}), useDcaMarketContext: () => ({ marketData: vue.reactive({}), fetchMarketIndicators: async () => {} }) },
    './useDcaCharts': { useDcaCharts: () => ({ renderCharts() {} }) },
    '@/utils/localDate': { localIsoDateDaysAgo: () => '2016-01-01', todayLocalIsoDate: () => '2026-11-29' },
  }).useDcaPage)
  try {
    await settle()
    const state = mounted.state
    assert.equal(state.displayAmount.value, 100)
    await state.runSimulation()
    assert.equal(sent[0].amount, 100)
    assert.equal(state.formatMoney(state.resultContext.value.amount, state.result.value.pricing_currency), '$100.00')
    assert.equal(snapshots.buildDcaSnapshot(state.config).config.amount, 100)
    displayCurrency.value = 'CNY'
    rates.value.CNY = 0
    assert.equal(state.canRunSimulation.value, false)
    assert.equal(state.displayAmount.value, '')
    state.displayAmount.value = 700
    await state.runSimulation()
    assert.equal(sent.length, 1)
    assert.equal(state.config.amount, 100)
    rates.value.CNY = 7
    assert.equal(state.displayAmount.value, 700)
    state.displayAmount.value = 1400
    assert.equal(state.config.amount, 200)
    state.config.symbol = 'HK_HSI'; await settle(); await state.runSimulation()
    assert.equal(state.displayAmount.value, 1400)
    assert.equal(sent[1].amount, 200)
    displayCurrency.value = 'USD'
    state.config.symbol = 'US_SP500'; await settle(); await state.runSimulation()
    assert.equal(state.displayAmount.value, 200)
    assert.equal(sent[2].amount, 200)
  } finally { mounted.unmount() }
})

for (const page of ['Compare', 'Dca']) {
  test(page + ' retries failed initialization and restores usable configuration', async () => {
    let failing = true, loads = 0
    const api = { getContract: async () => { loads++; if (failing) throw new Error('Network Error'); return contract },
      comparePairs: async () => ({ data_a: [{}], data_b: [{}], ratio_ohlc: [{}], statistics: {} }) }
    const modules = {
      '@/theme/palette.mjs': { DARK_PALETTE: {} },
      'vue-i18n': { useI18n: () => ({ t: key => key, locale: vue.ref('zh-CN') }) },
      'vue-router': { useRoute: () => ({ query: {} }) },
      '@/composables/pageSnapshot': storage,
      '@/modules/market': { ensureSymbolCatalogLoaded: async () => {}, isIndexSymbol: () => false },
      '@/composables/useTheme': { useTheme: () => ({ theme: vue.ref('light') }) },
      '@/composables/useRequestError': requestErrors,
      './api': { toolsApi: api }, './pageSnapshots': snapshots,
      '@/composables/useUserPreferences': { useUserPreferences: () => ({ timezone: vue.ref('Asia/Shanghai'), setTimezone() {} }) },
      '@/composables/useMoney': { useMoney: () => ({ displayCurrency: vue.ref('USD'), fromDisplayAmount: Number, formatDisplayNumber: Number, formatMoney: String }) },
      './useDcaMarketContext': { createEmptyMarketData: () => ({}), useDcaMarketContext: () => ({ marketData: vue.reactive({}), fetchMarketIndicators: async () => {} }) },
      './useDcaCharts': { useDcaCharts: () => ({ renderCharts() {} }) },
      '@/utils/localDate': { localIsoDateDaysAgo: () => '2016-01-01', todayLocalIsoDate: () => '2026-11-06' },
    }
    const name = 'use' + page + 'Page'
    const mounted = mount(load('modules/tools/' + name + '.ts', modules)[name])
    await settle()
    assert.equal(mounted.state.ready.value, false)
    assert.ok((mounted.state.initializationError ?? mounted.state.errorMessage).value)
    assert.equal(mounted.state.initializing.value, false)
    failing = false
    await mounted.state.initialize()
    assert.equal(loads, 2)
    assert.equal(mounted.state.ready.value, true)
    assert.equal((mounted.state.initializationError ?? mounted.state.errorMessage).value, '')
    assert.equal((mounted.state.canRunSimulation ?? mounted.state.canCompare).value, true)
    mounted.unmount()
  })
}

test('legacy UTC timestamps display the same instant as explicit UTC in Shanghai', () => {
  const { useDateTime } = load('composables/useDateTime.ts', {
    '@/utils/utcDate': utcDates,
    './useUserPreferences': { useUserPreferences: () => ({ timezone: vue.ref('Asia/Shanghai') }) },
    '@/i18n': { default: { global: { locale: vue.ref('zh-CN') } } },
  })
  const dates = useDateTime()
  assert.equal(dates.formatDateTime('2026-11-06T12:52:00'), dates.formatDateTime('2026-11-06T12:52:00Z'))
  assert.match(dates.formatDateTime('2026-11-06T12:52:00'), /20:52/)
})

test('dates follow the app language independently of the browser language', () => {
  const locale = vue.ref('zh-CN')
  const { useDateTime } = load('composables/useDateTime.ts', {
    '@/utils/utcDate': utcDates,
    './useUserPreferences': { useUserPreferences: () => ({ timezone: vue.ref('Asia/Shanghai') }) },
    '@/i18n': { default: { global: { locale } } },
  })
  const dates = useDateTime()
  const chinese = dates.formatDate('2026-11-06T12:52:00Z')
  locale.value = 'en'
  assert.notEqual(dates.formatDate('2026-11-06T12:52:00Z'), chinese)
  assert.match(dates.formatDate('2026-11-06T12:52:00Z'), /Nov/)
  assert.equal(dates.formatDate('2026-11-06'), '2026-11-06')
})

const binanceMarketShared = load('modules/market/binanceMarketShared.ts', { '@/composables/pageSnapshot': {}, './symbolCatalog': {} })

test('Binance spread warnings compare last trades per token and share the result across both venues', () => {
  const spread = (cash, future, symbol = 'INITUSDT', contract = symbol) => {
    const links = binanceMarketShared.marketAlternates([
      { symbol, market: 'spot', quote_asset: 'USDT', last_price: cash },
      { symbol: contract, market: 'usdm', quote_asset: 'USDT', last_price: future, mark_price: 1 },
    ], { [symbol]: contract })
    const result = links.get('spot:' + symbol).spread
    assert.equal(result, links.get('usdm:' + contract).spread)
    return result
  }
  assert.equal(spread(0.2632, 0.21894).percent.toFixed(2), '-16.82')
  for (const price of [null, 0, NaN, Infinity, 1.02, 0.98]) assert.equal(spread(1, price), undefined)
  assert.equal(spread(0, 1), undefined)
  for (const [prefix, units] of [['1000', 1000], ['10000', 10000], ['1M', 1e6], ['1000000', 1e6]]) {
    assert.equal(spread(0.000001, 0.000001 * units, 'PEPEUSDT', prefix + 'PEPEUSDT'), undefined)
    assert.equal(spread(0.000001, 0.0000011 * units, 'PEPEUSDT', prefix + 'PEPEUSDT').percent, 10)
  }
  assert.equal(spread(1, 1, '1000SATSUSDT'), undefined)
})

test('market failures with empty board objects are unavailable, while healthy empty results remain valid', async () => {
  let payload = { monitor: { items: [], updated_at: null }, spot_boards: { gainers: { items: [] } }, contract_boards: { gainers: { items: [] } }, load_errors: ['现货榜单', 'U本位24H'], refresh_status: { boards_ready: true, monitor_ready: true, snapshot_ready: false } }
  const pairs = { items: [{ symbol: 'ETHBTC', market: 'spot', quote_asset: 'BTC' }] }
  const { useBinanceMarketPageResource } = load('modules/market/useBinanceMarketPageResource.ts', {
    './api': { binanceMarketApi: { getBinanceMarketPage: async () => payload, getBinanceMarketPairs: async () => pairs } },
    './binanceMarketWarmSnapshot': { binanceMarketWarmSnapshot: { read: () => null, write() {} } },
    './binanceMarketShared': binanceMarketShared,
  })
  const scope = vue.effectScope()
  const state = scope.run(() => useBinanceMarketPageResource(vue.ref(10), vue.ref(false), vue.ref('zh-CN'), (key, params) => params?.labels || key))
  await state.fetchData()
  assert.equal(state.spotAvailable.value, false)
  assert.equal(state.contractAvailable.value, false)
  assert.equal(state.monitorAvailable.value, false)
  assert.equal(state.error.value, 'binanceMarket.tables.monitor')
  assert.deepEqual(state.pairs.value.items, pairs.items)
  payload = { ...payload, spot_boards: { gainers: { items: [{ symbol: 'BTCUSDT' }] } } }
  await state.fetchData()
  assert.equal(state.spotAvailable.value, true)
  assert.equal(state.contractAvailable.value, false)
  payload = { ...payload, monitor: { items: [], updated_at: '2026-11-13T00:00:00Z' }, load_errors: [], refresh_status: { boards_ready: true, monitor_ready: true, snapshot_ready: true } }
  await state.fetchData()
  assert.equal(state.contractAvailable.value, true)
  assert.equal(state.monitorAvailable.value, true)
  assert.equal(state.error.value, '')
  scope.stop()
})

test('a changed Binance threshold survives navigation and rejects an older pending page', async () => {
  const rise = vue.ref(5), pending = deferred(), calls = []
  const response = value => ({ monitor: { min_rise_pct: value, items: [{ symbol: 'TEST', price_change_pct: value + 1 }] } })
  const { useBinanceMarketPageResource } = load('modules/market/useBinanceMarketPageResource.ts', {
    './api': { binanceMarketApi: { getBinanceMarketPairs: async () => ({ items: [] }), getBinanceMarketPage: async ({ min_rise_pct }) => {
      calls.push(min_rise_pct)
      return calls.length === 2 ? pending.promise : response(min_rise_pct)
    } } },
    './binanceMarketWarmSnapshot': { binanceMarketWarmSnapshot: { read: () => null, write() {} } },
    './binanceMarketShared': binanceMarketShared,
  })
  const scope = vue.effectScope()
  try {
    const state = scope.run(() => useBinanceMarketPageResource(rise, vue.ref(false), vue.ref('zh-CN'), key => key))
    await state.fetchData()
    assert.equal(state.monitor.value.items[0].price_change_pct, 6)
    const old = state.fetchData()
    rise.value = 20
    assert.equal(state.monitor.value.items.length, 0)
    state.stopAutoRefresh()
    state.resume()
    await settle()
    pending.resolve(response(5))
    await old
    assert.deepEqual(calls, [5, 5, 20])
    assert.equal(state.monitor.value.items[0].price_change_pct, 21)
  } finally { scope.stop() }
})

test('address rankings use an explicit chain and format the API win-rate ratio', async () => {
  const formats = load('modules/format.ts', {
    '@/composables/useDateTime': {}, '@/composables/useMoney': {},
    '@/utils/number': { asNumber: value => value == null || !Number.isFinite(Number(value)) ? null : Number(value) },
  })
  const requests = []
  const { useWeb3MarketRankPage } = load('modules/market/useWeb3MarketRankPage.ts', {
    './useRankRequest': load('modules/market/useRankRequest.ts'),
    '@/theme/palette.mjs': { DARK_PALETTE: {} }, 'vue-i18n': { useI18n: () => ({ t: key => key }) },
    '@/composables/useTheme': { useTheme: () => ({ theme: vue.ref('light') }) }, '@/modules/format': formats,
    './api': { binanceWeb3Api: { getBinanceWeb3AddressPnlRank: async args => { requests.push(args); return { items: [{ address: args.chain_id, win_rate: 1 / 3 }] } } } },
    './binanceMarketShared': {},
    './useWeb3HeatRankPanel': { useWeb3HeatRankPanel: () => ({ web3UpdatedAt: vue.ref(null), fetchWeb3HeatRank: async () => {} }) },
    './web3MarketShared': { WEB3_ALL_CHAIN_ID: 'all', WEB3_SUPPORTED_CHAIN_OPTIONS: [{ value: '56', label: 'BSC' }, { value: '1', label: 'Ethereum' }], WEB3_KLINE_INTERVALS: [] },
  })
  const mounted = mount(useWeb3MarketRankPage)
  await settle()
  assert.equal(mounted.state.addressChainId.value, '56')
  assert.equal(requests[0].chain_id, '56')
  assert.equal(mounted.state.formatWinRate(1 / 3), '33.33%')
  assert.equal(mounted.state.formatWinRate(0), '0.00%')
  assert.equal(mounted.state.formatWinRate(null), '--')
  mounted.state.addressChainId.value = '1'
  await settle()
  assert.equal(requests.at(-1).chain_id, '1')
  assert.equal(mounted.state.addressPnl.value[0].address, '1')
  assert.ok(mounted.state.addressChainOptions.every(option => option.value !== 'all'))
  mounted.unmount()
})

for (const invalidStatus of ['stale', 'unavailable']) test(`halving prices reject ${invalidStatus} quotes and recover without replacing a good observation`, async () => {
  const previousWindow = globalThis.window
  globalThis.window = { setInterval: () => 1, clearInterval() {} }
  let response = { current_price: 999, timestamp: '2026-01-01T00:00:00Z', status: invalidStatus }
  const history = { items: [], coverage: { complete: true, missing_ranges: [] } }
  const { useHalvingMarketData } = load('modules/market/useHalvingMarketData.ts', {
    './useQuoteExpiry': quoteExpiry,
    './api': { marketHistoryApi: {
      getCurrentPrice: async () => response,
      getBitcoinHalving: async () => ({}),
    } },
    './priceHistoryStore': { usePriceHistoryStore: () => ({
      readPriceHistory: () => history, getPriceHistoryError: () => '', isPriceHistoryLoading: () => false,
      getPriceHistory: async () => history,
    }) },
  })
  const mounted = mount(() => useHalvingMarketData(key => key))
  try {
    await settle()
    assert.equal(mounted.state.currentPrice.value, null)
    assert.ok(mounted.state.error.value)
    response = { current_price: 100, timestamp: '2026-01-02T00:00:00Z', status: 'fresh' }
    await mounted.state.retry()
    assert.equal(mounted.state.currentPrice.value, 100)
    assert.equal(mounted.state.currentPriceUpdatedAt.value, response.timestamp)
    assert.equal(mounted.state.error.value, '')
    response = { current_price: 999, timestamp: '2026-01-03T00:00:00Z', status: invalidStatus }
    await mounted.state.retry()
    assert.equal(mounted.state.currentPrice.value, 100)
    assert.equal(mounted.state.currentPriceUpdatedAt.value, '2026-01-02T00:00:00Z')
    assert.ok(mounted.state.error.value)
  } finally {
    mounted.unmount()
    globalThis.window = previousWindow
  }
})

test('quote validity ends without a response and replacing a deadline cancels the previous expiry', t => {
  t.mock.timers.enable({ apis:['setTimeout','Date'],now:Date.UTC(2026,0,1) })
  const hook=mount(()=>quoteExpiry.useQuoteExpiry()), validity=hook.state
  const deadline=ms=>new Date(Date.now()+ms).toISOString()
  assert.equal(validity.accept(deadline(100)),true)
  t.mock.timers.tick(99)
  assert.equal(validity.expired.value,false)
  t.mock.timers.tick(1)
  assert.equal(validity.expired.value,true)
  assert.equal(validity.accept(deadline(0)),false)
  assert.equal(validity.accept('invalid'),false)
  assert.equal(validity.accept(deadline(50)),true)
  assert.equal(validity.accept(deadline(100)),true)
  t.mock.timers.tick(50)
  assert.equal(validity.expired.value,false)
  hook.unmount()
  t.mock.timers.tick(200)
  assert.equal(validity.expired.value,false)
})

test('halving history reports partial coverage while retaining available chart observations', async () => {
  const previousWindow = globalThis.window
  globalThis.window = { setInterval: () => 1, clearInterval() {} }
  const history = vue.reactive({ items: [{ timestamp: 1767225600000, close: 100 }],
    coverage: { complete: false, missing_ranges: [{ start_ts: 1767312000000, end_ts: 1767398400000 }] } })
  const { useHalvingMarketData } = load('modules/market/useHalvingMarketData.ts', {
    './useQuoteExpiry': quoteExpiry,
    './api': { marketHistoryApi: {
      getCurrentPrice: async () => ({ current_price: 101, status: 'fresh', timestamp: '2026-01-03T00:00:00Z' }),
      getBitcoinHalving: async () => ({}),
    } },
    './priceHistoryStore': { usePriceHistoryStore: () => ({
      readPriceHistory: () => history, getPriceHistoryError: () => '', isPriceHistoryLoading: () => false,
      getPriceHistory: async () => history,
    }) },
  })
  const mounted = mount(() => useHalvingMarketData(key => key))
  try {
    await settle()
    assert.equal(mounted.state.historyData.value.length, 1)
    assert.ok(mounted.state.error.value)
    history.coverage.complete = true
    await mounted.state.retry()
    assert.equal(mounted.state.currentPrice.value, 101)
    assert.equal(mounted.state.error.value, '')
  } finally {
    mounted.unmount()
    globalThis.window = previousWindow
  }
})
