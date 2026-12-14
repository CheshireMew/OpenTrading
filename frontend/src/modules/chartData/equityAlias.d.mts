import type { ChartSymbol } from '../chartWorkspace/generatedContracts'
export function equityAliasFor(ticker: string): (symbol: ChartSymbol) => boolean
