import { equityAliasFor } from '../chartData/equityAlias.mjs'
import type { ChartPreview } from '../chartData/history'
import type { SymbolDescriptor, SymbolInfo } from '@luxalgo/vela'
import { chartApi, type ChartSymbol } from './api'
import { cw, exchangeLabel } from './locale'
import { catalogSymbolIcon } from './symbolIcons'
import { marketLabelKey, marketSymbolType } from './symbolSearch'
import { fromVela, velaSymbol } from './marketIdentity'

export class ProviderCatalog {
  catalog:ChartSymbol[] = []
  preview?: ChartPreview
  private closed = false
  private catalogRequests = new Map<string, Promise<void>>()

  constructor(private discovered?: (symbol: ChartSymbol) => void) {}

  destroy() {
    this.closed = true
    this.catalogRequests.clear()
  }

  async resolve(ticker:string):Promise<ChartSymbol> {
    const normalized = fromVela(ticker)
    if (this.closed) throw new DOMException('Chart disposed', 'AbortError')
    const preview = this.preview
    if (preview?.symbol === normalized) return (preview.cached ?? await preview.load()).symbol
    if (!this.catalog.length) this.catalog = await chartApi.symbols(normalized)
    if (this.closed) throw new DOMException('Chart disposed', 'AbortError')
    const parts = normalized.split(':')
    const exactVenueId = normalized.startsWith('hyperliquid:') && parts.length >= 3
    const symbol = parts[parts.length-1]!.replace(/\.P$/, '')
    const exchange = parts.length > 1 ? parts[0]!.toLowerCase() : 'binance'
    const market = parts.length > 2 ? parts[1]!.toLowerCase() : normalized.endsWith('.P') ? 'usdm' : 'spot'
    const find = () => this.catalog.find(s => s.id === normalized)
      ?? this.catalog.find(equityAliasFor(normalized))
      ?? (exactVenueId ? undefined : this.catalog.find(s => s.symbol === symbol && s.exchange === exchange && s.market === market))
    let result = find()
    if (!result||result.metadata?.symbol_verified===false) {
      // Catalogs publish independently. A saved layout may refer to a venue
      // that is still loading; never substitute another market with that symbol.
      const key = result?.metadata?.symbol_verified===false?result.id:exactVenueId||/^(?:NASDAQ|NYSE|AMEX|NYSEARCA|BATS|SSE|SZSE|HKEX|XETRA):/i.test(normalized)||/\.US$/i.test(normalized)?normalized:`${exchange}:${market}:${symbol}`
      let request = this.catalogRequests.get(key)
      if (!request) {
        request = chartApi.symbols(key).then(catalog => {
          if (!this.closed) this.catalog.splice(0, this.catalog.length, ...catalog)
        }).finally(() => { this.catalogRequests.delete(key) })
        this.catalogRequests.set(key, request)
      }
      await request
      result = find()
      if (result && !this.closed) this.discovered?.(result)
    }
    if (!result) throw new Error(cw('symbolUnavailable',{symbol:ticker}))
    return result
  }
  async listSymbols():Promise<SymbolDescriptor[]> {
    // A preview has an explicit market and no symbol picker.
    if (this.preview) return []
    if (!this.catalog.length) this.catalog = await chartApi.symbols()
    return this.catalog.map(s=>({ticker:s.id,description:`${s.name} · ${exchangeLabel(s.exchange)} · ${cw(marketLabelKey(s.market, s.metadata?.is_delivery === true))}`,type:s.metadata?.price_basis === 'reference_index' ? 'index' : marketSymbolType(s.market),market:s.market}))
  }
  resolveSymbolIcon(symbol: SymbolDescriptor) { return catalogSymbolIcon(this.catalog, symbol.ticker) }
  async getSymbolInfo(ticker:string):Promise<SymbolInfo> {
    const s = await this.resolve(ticker)
    return { ...s.metadata,ticker:s.symbol,tickerid:velaSymbol(s.id),prefix:s.exchange,currency:s.currency,
      timezone:s.timezone,session:s.session,type:s.metadata?.price_basis === 'reference_index' ? 'index' : marketSymbolType(s.market),description:s.name}
  }
}
