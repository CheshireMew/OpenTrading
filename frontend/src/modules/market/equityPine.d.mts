import type { ChartSymbol } from '../chartWorkspace/generatedContracts'

export interface ScreenScript {
  source: string
  libraries: Record<string, string>
  settings: { inputs?: Record<string, unknown>; props?: Record<string, unknown> }
}
export interface ScreenSnapshot {
  symbol: ChartSymbol
  rows: number[][]
  timeframe: string
  step: number
}
export type PineValues = Record<string, number | null>
export function prepareScreenScript(script: ScreenScript): Promise<void>
export function evaluateScreenScript(script: ScreenScript, snapshot: ScreenSnapshot): Promise<PineValues>
