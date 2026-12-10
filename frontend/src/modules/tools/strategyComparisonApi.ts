import { apiGet, apiPost } from '@/api/request'

export const strategyComparisonApi = {
  status: (signal?: AbortSignal) => apiGet('get_strategy_comparison', { signal }),
  curve: (since?: number, signal?: AbortSignal, until?: number, limit?: number) => apiGet('get_strategy_comparison_curve', { query: { since, until, limit }, signal }),
  fills: (signal?: AbortSignal) => apiGet('get_strategy_comparison_fills', { query: { offset: 0, limit: 30 }, signal }),
  history: (since?: number, signal?: AbortSignal, until?: number, limit?: number) => apiGet('get_strategy_comparison_history', { query: { since, until, limit }, signal }),
  start: () => apiPost('start_strategy_comparison', { initial_equity: 100000 }, { timeout: 120_000 }),
  stop: () => apiPost('stop_strategy_comparison', { close_positions: true }, { timeout: 120_000 }),
}
