import type { ChartBar, ChartMinuteHistory } from '../chartWorkspace/generatedContracts'
export function minuteBars(page: ChartMinuteHistory, symbol: string, start: number, end: number): ChartBar[]
