import type { ResearchAlertCreateCommand } from '@/modules/research/contracts'
import { getLocalStorage } from '@/utils/storage'

export const PRICE_ALERT_DEFAULTS_KEY = 'opentrading:price-alert-defaults'
export type PriceAlertDefaults = {
  operator: ResearchAlertCreateCommand['operator']
  once: boolean
  sound: boolean
  windows: boolean
}
const operators = new Set(['crosses', 'crosses_above', 'crosses_below', 'gte', 'lte'])
function normalize(value: unknown): PriceAlertDefaults {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return {
    operator: operators.has(String(input.operator)) ? input.operator as PriceAlertDefaults['operator'] : 'crosses',
    once: typeof input.once === 'boolean' ? input.once : true,
    sound: typeof input.sound === 'boolean' ? input.sound : true,
    windows: typeof input.windows === 'boolean' ? input.windows : true,
  }
}
export function readPriceAlertDefaults(): PriceAlertDefaults {
  try { return normalize(JSON.parse(getLocalStorage()?.getItem(PRICE_ALERT_DEFAULTS_KEY) ?? '{}')) }
  catch { return normalize(undefined) }
}
export function writePriceAlertDefaults(value: PriceAlertDefaults): PriceAlertDefaults {
  const storage = getLocalStorage()
  if (!storage) throw new Error('Browser preferences are unavailable')
  const defaults = normalize(value)
  storage.setItem(PRICE_ALERT_DEFAULTS_KEY, JSON.stringify(defaults))
  return defaults
}
