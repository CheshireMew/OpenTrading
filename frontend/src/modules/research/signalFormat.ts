export const signalNumber = (value?: number | null) => value == null ? '--' : new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 }).format(value)
export const percent = (value?: number | null) => value == null ? '--' : `${value.toFixed(2)}%`
export const signedPercent = (value?: number | null) => value == null ? '--' : `${value > 0 ? '+' : ''}${value.toFixed(2)}%`
