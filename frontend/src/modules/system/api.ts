import { apiGet, apiPost, apiPut } from '@/api/request'
import type {
  FredConfigResponse,
  FredConfigUpdateRequest,
  CurrencyRatesResponse,
  LlmProviderConfigResponse,
  LlmProviderConfigUpdateRequest,
  SystemConfigResponse,
  DataHealthResponse,
  DataRepairCommand,
  DataRepairResponse,
  BinanceAccountConfigResponse,
  BinanceAccountUpdateRequest,
  BinanceTradeHistoryResponse,
} from './contracts'

export const systemApi = {
  syncAlphaPilot() {
    return apiPost('sync_alphapilot')
  },
  getFredConfig(): Promise<FredConfigResponse> {
    return apiGet('get_fred_config')
  },
  saveFredConfig(body: FredConfigUpdateRequest): Promise<FredConfigResponse> {
    return apiPut('update_fred_config', body, { timeout: 30_000 })
  },
  checkFredConfig(): Promise<FredConfigResponse> {
    return apiGet('check_fred_config', { timeout: 30_000 })
  },
  getBinanceAccount(): Promise<BinanceAccountConfigResponse> {
    return apiGet('get_binance_account_config')
  },
  saveBinanceAccount(body: BinanceAccountUpdateRequest): Promise<BinanceAccountConfigResponse> {
    return apiPut('update_binance_account_config', body, { client: 'longTask', timeout: 60_000 })
  },
  checkBinanceAccount(): Promise<BinanceAccountConfigResponse> {
    return apiGet('check_binance_account', { client: 'longTask', timeout: 60_000 })
  },
  binanceTrades(symbol: string, days = 30, refresh = false, signal?: AbortSignal): Promise<BinanceTradeHistoryResponse> {
    return apiGet('get_binance_trade_history', { query: { symbol, days, refresh }, client: 'longTask', timeout: 180_000, signal })
  },
  getDataHealth(): Promise<DataHealthResponse> {
    return apiGet('get_data_health', { client: 'longTask', timeout: 60_000 })
  },
  repairData(body: DataRepairCommand): Promise<DataRepairResponse> {
    return apiPost('repair_data_source', body, {
      client: 'longTask',
      // The supported ten-year hourly range is hydrated in nine bounded windows.
      ...(body.action === 'hydrate_symbol_history' ? { timeout: 1_200_000 } : {}),
    })
  },
  getConfig(): Promise<SystemConfigResponse> {
    return apiGet('get_config')
  },

  getCurrencyRates(): Promise<CurrencyRatesResponse> {
    return apiGet('get_currencies')
  },

  getLlmConfig(): Promise<LlmProviderConfigResponse> {
    return apiGet('get_llm_config')
  },

  updateLlmConfig(body: LlmProviderConfigUpdateRequest): Promise<LlmProviderConfigResponse> {
    return apiPut('update_llm_config', body)
  },

}


