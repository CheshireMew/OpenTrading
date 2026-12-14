import type { ComparisonAccount } from '@/modules/tools/generatedContracts'

export type Sleeve = ComparisonAccount['id']

const dark = {
  donchian: '#789FE2', momentum: '#56B6A2', neutral: '#DD8997', aroon_v2: '#B39BD9',
  supertrend: '#D6AC6B', ema20_5m: '#97CAD9', structure_1h: '#B3BE80', buy_hold: '#888E96',
}
const light = {
  donchian: '#365EAE', momentum: '#18786C', neutral: '#B24563', aroon_v2: '#7951A6',
  supertrend: '#A26016', ema20_5m: '#297F9F', structure_1h: '#667824', buy_hold: '#858991',
}

export function seriesColors(theme: string): Record<Sleeve, string> {
  return theme === 'dark' ? dark : light
}

// Use the same stroke samples in the chart and its legend.
export const dashes: Partial<Record<Sleeve, number[]>> = {
  ema20_5m: [8, 3],
  structure_1h: [6, 3, 2, 3],
  buy_hold: [3, 4],
}
