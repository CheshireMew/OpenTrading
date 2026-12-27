import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'

function load(path, imports = {}) {
  const source = fs.readFileSync(new URL('../src/' + path + '.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  new Function('require', 'exports', code)(id => {
    if (!imports[id]) throw Error('Unexpected import ' + id)
    return imports[id]
  }, exports)
  return exports
}
const shared = load('utils/symbolSearch')
const { searchChartSymbols, matchesChartSymbol, matchesSymbolMarket } = load('modules/chartWorkspace/symbolSearch', { '../../utils/symbolSearch': shared })
const coin = (base, market = 'spot', extra = {}) => ({
  id: 'binance:' + market + ':' + base + 'USDT', symbol: base + 'USDT', name: base + '/USDT',
  market, exchange: 'binance', currency: 'USDT', timeframes: ['1m'], metadata: { basecurrency: base }, ...extra,
})
const ids = rows => rows.map(row => row.id)

test('Binance pairs are searchable with any quote and perpetual and delivery results stay distinct', () => {
  const pair = (market, symbol, name, delivery = false) => ({
    id: `binance:${market}:${symbol}`, exchange: 'binance', market, symbol, name, currency: name.split('/')[1].split(' ')[0],
    metadata: { basecurrency: name.split('/')[0], is_delivery: delivery },
  })
  const spot = pair('spot', 'ETHUSDC', 'ETH/USDC'), perp = pair('usdm', 'ETHUSDC', 'ETH/USDC')
  const coinm = pair('coinm', 'BTCUSD_PERP', 'BTC/USD')
  const dated = pair('coinm', 'BTCUSD_270326', 'BTC/USD 270326', true)
  const usdDated = pair('usdm', 'BTCUSDT_270625', 'BTC/USDT 270625', true)
  const alpha = pair('alpha', 'ALPHA_11U', 'ABC/U')
  const catalog = [coin('ETH'), perp, spot, dated, usdDated, coinm, alpha, pair('spot', 'ETHTRY', 'ETH/TRY')]
  for (const query of ['ethusdc', 'ETH/USDC', 'eth-usdc']) assert.deepEqual(searchChartSymbols(catalog, query), [spot, perp])
  assert.deepEqual(searchChartSymbols(catalog, 'BINANCE:ETHUSDC.P'), [perp])
  assert.deepEqual(searchChartSymbols(catalog, 'BINANCE:BTCUSD.P'), [coinm])
  assert.deepEqual(searchChartSymbols(catalog, 'BINANCE:BTCUSDT_270625'), [usdDated])
  assert.deepEqual(searchChartSymbols(catalog, 'abcu'), [alpha])
  assert.equal(searchChartSymbols(catalog, 'ethtry')[0].currency, 'TRY')
  assert.deepEqual(catalog.filter(s => matchesSymbolMarket(s, 'delivery')), [dated, usdDated])
  assert.deepEqual(catalog.filter(s => matchesSymbolMarket(s, 'usdm')), [perp, coinm])
})

test('Hyperliquid search distinguishes same-name contracts on different markets', () => {
  const contract = dex => coin('TSLA', 'usdm', {
    id: 'hyperliquid:usdm:' + dex + ':TSLA', exchange: 'hyperliquid', currency: 'USDC',
    name: dex + ':TSLA/USDC', symbol: dex + ':TSLA',
  })
  const xyz = contract('xyz'), alt = contract('alt'), binance = coin('TSLA', 'usdm')
  const catalog = [binance, alt, xyz]
  assert.deepEqual(ids(searchChartSymbols(catalog, 'hyperliquid:TSLA')), [alt.id, xyz.id])
  for (const query of ['xyz:TSLA', 'Hyperliquid:xyz:TSLA.P', xyz.id]) {
    assert.deepEqual(ids(searchChartSymbols(catalog, query)), [xyz.id], query)
  }
})

test('exact BNB assets precede ticker prefixes, name matches and market text regardless of catalog order', () => {
  const spot = coin('BNB'), future = coin('BNB', 'usdm')
  const holder = coin('BNBHolder', 'web3'), alias = coin('BAS', 'alpha', { aliases: ['BNB Attestation Service'] })
  const partial = coin('XBNB'), context = coin('UNRELATED', 'web3', { exchange: 'bnb-chain' })
  const catalog = [holder, context, alias, partial, future, spot]
  const ranked = searchChartSymbols(catalog, ' bNb ')
  assert.deepEqual(ids(ranked), ids([spot, future, holder, alias, partial, context]))
  assert.deepEqual(ids(searchChartSymbols([...catalog].reverse(), 'bnb')), ids(ranked))
  assert.deepEqual(searchChartSymbols(catalog, ''), catalog)
})

test('trading pair separators, Chinese names and market-qualified words keep meaningful matches', () => {
  const bnb = coin('BNB'), other = coin('BNBHolder')
  for (const query of ['BNBUSDT', 'bnb/usdt', 'bnb-usdt', ' bnb / usdt ', bnb.id]) {
    assert.equal(searchChartSymbols([other, bnb], query)[0]?.id, bnb.id, query)
  }
  const dollar = { ...coin('US_DXY', 'index'), symbol: 'US_DXY', name: 'US Dollar Index', aliases: ['美指', 'DX-Y.NYB'], metadata: { name_zh: '美元指数' } }
  for (const query of ['美元指数', '美指', 'DX-Y.NYB']) assert.equal(matchesChartSymbol(dollar, query), true)
  const future = coin('BNB', 'usdm')
  for (const query of ['BINANCE:BNBUSDT', 'binance:bnb/usdt']) {
    assert.deepEqual(ids(searchChartSymbols([future, bnb], query)), [bnb.id], query)
  }
  for (const query of ['BNBUSDT.P', 'BINANCE:BNBUSDT.P', 'bnb/usdt.p']) {
    assert.deepEqual(ids(searchChartSymbols([bnb, future], query)), [future.id], query)
  }
  assert.deepEqual(ids(searchChartSymbols([bnb, future], 'bnb 永续', info => info.market === 'usdm' ? '币安永续' : '币安现货')), [future.id])
  assert.equal(matchesChartSymbol(dollar, '贸易加权'), false)
})

test('exact matches survive result limits and remote results share the same relevance ordering', () => {
  const exact = coin('BNB'), prefixes = Array.from({ length: 120 }, (_, i) => coin('BNB' + i))
  const remoteExact = { ...coin('BNB', 'stock'), symbol: 'BNB', name: 'BNB Company' }
  const semantic = { ...coin('OTHER', 'stock'), name: 'Provider synonym' }
  const refreshed = { ...exact, metadata: { basecurrency: 'BNB', refreshed: true } }
  const ranked = searchChartSymbols([...prefixes, exact], 'bnb', undefined, [semantic, remoteExact, refreshed])
  assert.deepEqual(ids(ranked.slice(0, 2)), [exact.id, remoteExact.id])
  assert.equal(ranked.filter(row => row.id === exact.id).length, 1)
  assert.equal(ranked[0].metadata.refreshed, true)
  assert.equal(ranked.at(-1).id, semantic.id)
  assert.equal(ranked.slice(0, 100)[0].id, exact.id)
  assert.equal(searchChartSymbols([semantic], 'bnb').length, 0)
})

test('address lookup preserves Solana case and chain identity even for remote results', () => {
  const address = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
  const sol = { ...coin('SAME', 'web3'), id: 'web3:solana:' + address, symbol: address, exchange: 'solana',
    metadata: { contract_address: address, platform: 'solana' } }
  assert.deepEqual(ids(searchChartSymbols([sol], address)), [sol.id])
  assert.deepEqual(searchChartSymbols([], address.toLowerCase(), undefined, [sol]), [])
  assert.deepEqual(searchChartSymbols([], 'bsc:' + address, undefined, [sol]), [])
  const evmAddress = '0x' + 'ab'.repeat(20)
  const evm = { ...sol, id: 'web3:bsc:' + evmAddress, symbol: evmAddress, exchange: 'bsc', metadata: { contract_address: evmAddress, platform: 'bsc' } }
  assert.deepEqual(ids(searchChartSymbols([evm], evmAddress.toUpperCase().replace('0X', '0x'))), [evm.id])
})

test('shared catalogs rank exact base symbols and names above broad aliases', () => {
  const rank = (symbol, name, aliases = []) => shared.symbolSearchRank('bnb', { codes: shared.symbolSearchCodes(symbol, name), names: [name], aliases })
  assert.ok(rank('BNB/USDT', 'BNB') < rank('BNBHolder/USDT', 'BNBHolder'))
  assert.ok(rank('BNBHolder/USDT', 'BNBHolder') < rank('BAS/USDT', 'BAS', ['A token on BNB']))
  assert.equal(shared.symbolSearchRank('nothing', { codes: ['BNB/USDT'] }), undefined)
})
