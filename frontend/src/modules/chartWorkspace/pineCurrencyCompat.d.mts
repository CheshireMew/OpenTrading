export const pineCurrencyCodes: readonly string[]
export function setPineCurrencyLoader(loader: ((from: string, to: string) => Promise<unknown>) | undefined): void
export function pineCurrencyTime(bar: {time?:number;openTime?:number;closeTime?:number;closed?:boolean}, timeframe: string, now?: number): number
export function currencyRateAt(dataset: any, time: number): number
export function nominalCurrencyData(from: string, to: string): any
