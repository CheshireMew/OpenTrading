export function liquidityFormat(locale: Readonly<{ value: string }>) {
  const n = (value: number | null | undefined, decimals = 2) => typeof value === 'number' && Number.isFinite(value)
    ? value.toLocaleString(locale.value, { maximumFractionDigits: decimals }) : '—'
  const pct = (value: number | null | undefined) => value == null ? '—' : `${n(value, 1)}%`
  const signed = (value: number | null | undefined, decimals = 2) => value != null && value > 0 ? `+${n(value, decimals)}` : n(value, decimals)
  return { n, pct, signed }
}
