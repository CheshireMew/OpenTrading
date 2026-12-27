import { apiGet, apiPost } from '@/api/request'
import type {
  BitcoinHalvingResponse,
  BinanceContractResearchDetailResponse,
  BinanceMarketPageResponse,
  BinanceMarketPairsResponse,
  BinanceMarketScoresResponse,
  BinanceLinkageRequest,
  BinanceLinkageResponse,
  BinanceWeb3HeatRankBoardsResponse,
  BinanceWeb3AddressPnlResponse,
  BinanceWeb3TokenAuditResponse,
  BinanceWeb3TokenDynamicResponse,
  BinanceWeb3TokenKlineResponse,
  CurrentPriceBatchResponse,
  CurrentPriceResponse,
  RealtimeResponse,
  KlineTailResponse,
  MarketHistoryResponse,
  MarketHistoryBatchResponse,
  MarketIndicatorResponse,
  MarketIndexHistoryResponse,
  MarketSymbolSearchResponse,
  GetBinanceMarketContractDetailQueryParams,
  GetBinanceMarketPageQueryParams,
  GetBinanceMarketScoresQueryParams,
  GetBinanceMarketKlinesQueryParams,
  GetBinanceWeb3AddressPnlRankQueryParams,
  GetBinanceWeb3HeatRankBoardsQueryParams,
  GetBinanceWeb3TokenAuditQueryParams,
  GetBinanceWeb3TokenDynamicQueryParams,
  GetBinanceWeb3TokenKlineQueryParams,
  GetCurrentPriceBatchQueryParams,
  GetCurrentPriceQueryParams,
  GetIndexHistoryQueryParams,
  GetIndexPricingHistoryQueryParams,
  GetKlineTailQueryParams,
  GetLatestKlinesQueryParams,
  GetMarketFullHistoryBatchQueryParams,
  GetMarketFullHistoryQueryParams,
  GetMarketHistoryQueryParams,
  GetMarketIndicatorsQueryParams,
  GetRealtimeAnalysisQueryParams,
} from './contracts'

const MARKET_API_TIMEOUT_MS = {
  standard: 15000,
  liveMarket: 30000,
  history: 30000,
  externalMarket: 30000,
} as const

export const marketCatalogApi = {
  getSymbols(waitForRefresh = false): Promise<MarketSymbolSearchResponse[]> {
    return apiGet('list_market_symbols', { query: { wait: waitForRefresh }, ...(waitForRefresh ? { timeout: 90000 } : {}) })
  },
}

export const marketLiveApi = {
  getRealtime(params: GetRealtimeAnalysisQueryParams): Promise<RealtimeResponse> {
    return apiGet('get_realtime_analysis', { query: params, timeout: MARKET_API_TIMEOUT_MS.liveMarket })
  },
}

export const marketInsightApi = {
  getIndicators(params: GetMarketIndicatorsQueryParams): Promise<MarketIndicatorResponse[]> {
    return apiGet('get_market_indicators', { query: params })
  },
}

export const marketHistoryApi = {
  getBitcoinHalving(signal: AbortSignal): Promise<BitcoinHalvingResponse> {
    return apiGet('get_bitcoin_halving', { signal })
  },

  getPriceSeriesWindow(params: GetMarketHistoryQueryParams): Promise<MarketHistoryResponse> {
    return apiGet('get_market_history', { query: params, timeout: MARKET_API_TIMEOUT_MS.history })
  },

  getLatestKlines(params: GetLatestKlinesQueryParams): Promise<MarketHistoryResponse> {
    return apiGet('get_latest_klines', { query: params, timeout: MARKET_API_TIMEOUT_MS.liveMarket })
  },

  getPriceSeriesTail(params: GetKlineTailQueryParams): Promise<KlineTailResponse> {
    return apiGet('get_kline_tail', { query: params, timeout: MARKET_API_TIMEOUT_MS.liveMarket })
  },

  getCurrentPrice(params: GetCurrentPriceQueryParams): Promise<CurrentPriceResponse> {
    return apiGet('get_current_price', { query: params, timeout: MARKET_API_TIMEOUT_MS.liveMarket })
  },

  getCurrentPriceBatch(params: GetCurrentPriceBatchQueryParams): Promise<CurrentPriceBatchResponse> {
    return apiGet('get_current_price_batch', { query: params, timeout: MARKET_API_TIMEOUT_MS.liveMarket })
  },

  getPriceHistory(params: GetMarketFullHistoryQueryParams): Promise<MarketHistoryResponse> {
    return apiGet('get_market_full_history', { query: params, timeout: MARKET_API_TIMEOUT_MS.history })
  },

  getBatchPriceHistory(params: GetMarketFullHistoryBatchQueryParams): Promise<MarketHistoryBatchResponse> {
    return apiGet('get_market_full_history_batch', { query: params, timeout: MARKET_API_TIMEOUT_MS.history })
  },
}

export const marketIndexApi = {
  getIndexHistory(params: GetIndexHistoryQueryParams): Promise<MarketIndexHistoryResponse> {
    return apiGet('get_index_history', { query: params, timeout: MARKET_API_TIMEOUT_MS.history })
  },

  getIndexPricingHistory(params: GetIndexPricingHistoryQueryParams): Promise<MarketIndexHistoryResponse> {
    return apiGet('get_index_pricing_history', { query: params, timeout: MARKET_API_TIMEOUT_MS.history })
  },
}

export const binanceMarketApi = {
  getBinanceMarketKlines(params: GetBinanceMarketKlinesQueryParams): Promise<MarketHistoryResponse> {
    return apiGet('get_binance_market_klines', { query: params, timeout: MARKET_API_TIMEOUT_MS.externalMarket })
  },

  getBinanceMarketContractDetail(params: GetBinanceMarketContractDetailQueryParams): Promise<BinanceContractResearchDetailResponse> {
    return apiGet('get_binance_market_contract_detail', { query: params, timeout: MARKET_API_TIMEOUT_MS.externalMarket })
  },

  getBinanceMarketPairs(): Promise<BinanceMarketPairsResponse> {
    return apiGet('get_binance_market_pairs', { timeout: MARKET_API_TIMEOUT_MS.externalMarket })
  },

  getBinanceMarketScores(params: GetBinanceMarketScoresQueryParams): Promise<BinanceMarketScoresResponse> {
    return apiGet('get_binance_market_scores', { query: params, timeout: MARKET_API_TIMEOUT_MS.externalMarket })
  },

  getBinanceMarketLinkage(params: BinanceLinkageRequest): Promise<BinanceLinkageResponse> {
    return apiPost('get_binance_market_linkage', params, { timeout: MARKET_API_TIMEOUT_MS.standard })
  },

  getBinanceMarketPage(params: GetBinanceMarketPageQueryParams = {}): Promise<BinanceMarketPageResponse> {
    return apiGet('get_binance_market_page', { query: params, timeout: MARKET_API_TIMEOUT_MS.externalMarket })
  },
}

export const binanceWeb3Api = {
  getBinanceWeb3AddressPnlRank(params: GetBinanceWeb3AddressPnlRankQueryParams): Promise<BinanceWeb3AddressPnlResponse> {
    return apiGet('get_binance_web3_address_pnl_rank', { query: params, timeout: MARKET_API_TIMEOUT_MS.externalMarket })
  },

  getBinanceWeb3HeatRankBoards(params: GetBinanceWeb3HeatRankBoardsQueryParams = {}): Promise<BinanceWeb3HeatRankBoardsResponse> {
    return apiGet('get_binance_web3_heat_rank_boards', { query: params, timeout: MARKET_API_TIMEOUT_MS.externalMarket })
  },

  getBinanceWeb3TokenDynamic(params: GetBinanceWeb3TokenDynamicQueryParams): Promise<BinanceWeb3TokenDynamicResponse> {
    return apiGet('get_binance_web3_token_dynamic', { query: params, timeout: MARKET_API_TIMEOUT_MS.externalMarket })
  },

  getBinanceWeb3TokenKline(params: GetBinanceWeb3TokenKlineQueryParams): Promise<BinanceWeb3TokenKlineResponse> {
    return apiGet('get_binance_web3_token_kline', { query: params, timeout: MARKET_API_TIMEOUT_MS.externalMarket })
  },

  getBinanceWeb3TokenAudit(params: GetBinanceWeb3TokenAuditQueryParams): Promise<BinanceWeb3TokenAuditResponse> {
    return apiGet('get_binance_web3_token_audit', { query: params, timeout: MARKET_API_TIMEOUT_MS.externalMarket })
  },
}
