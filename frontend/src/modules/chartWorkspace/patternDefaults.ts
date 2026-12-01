import { getLocalStorage } from '@/utils/storage'

const KEY = 'opentrading:pattern-search-defaults'
export type PatternDefaults = { bars: number; horizon: number; lookback: string; matchAmplitude: boolean; searchFrom: string; searchTo: string }
const normalize = (value: Partial<PatternDefaults> = {}): PatternDefaults => ({
  bars: Number.isInteger(value.bars) && value.bars! >= 12 && value.bars! <= 500 ? value.bars! : 64,
  horizon: [10, 30, 60, 120].includes(Number(value.horizon)) ? Number(value.horizon) : 30,
  lookback: ['all', '30', '90', '365', '1095', 'custom'].includes(value.lookback ?? '') ? value.lookback! : 'all',
  matchAmplitude: value.matchAmplitude === true,
  searchFrom: typeof value.searchFrom === 'string' ? value.searchFrom : '',
  searchTo: typeof value.searchTo === 'string' ? value.searchTo : '',
})
export function readPatternDefaults(): PatternDefaults {
  try { return normalize(JSON.parse(getLocalStorage()?.getItem(KEY) ?? '{}') ?? {}) }
  catch { return normalize() }
}
export function writePatternDefaults(value: PatternDefaults) {
  try { getLocalStorage()?.setItem(KEY, JSON.stringify(normalize(value))) } catch { /* Session settings remain usable. */ }
}
