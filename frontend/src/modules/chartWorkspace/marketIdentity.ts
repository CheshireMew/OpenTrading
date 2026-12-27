import { backendTimeframe } from './intervals.mjs'
export { velaTimeframe } from './intervals.mjs'

export const velaSymbol = (id: string) => 'opentrading:' + id
export const fromVela = (id: string) => id.replace(/^(?:opentrading|heimdall|replay\d*):/, '')

// Keep the enumerable SDK aliases and the original order for choosing the first chart.
const aliases = ['1', '5', '15', '30', '60', '240', 'D', '1D', 'W', '1W', 'M', '1M']
const defaults = Object.fromEntries(aliases.map(key => [key, backendTimeframe(key)]))
export const timeframes = new Proxy<Record<string, string>>(defaults, {
  get: (target, key) => typeof key === 'string' ? target[key] ?? backendTimeframe(key) : Reflect.get(target, key),
})

export function initialChartTimeframe(available: readonly string[]) {
  if (available.includes('1h')) return '60'
  return aliases.find(key => available.includes(defaults[key]!)) ?? 'D'
}
