import type { ChartSymbol } from '../chartWorkspace/generatedContracts'

export const capitalUnit = (symbol?: ChartSymbol) => symbol?.metadata?.quote_unit === 'points'
  ? 'points:' + symbol.id : String(symbol?.currency ?? '').toUpperCase()
