export function comparisonFormat(locale: Readonly<{ value: string }>, prefix: 'strategy' | 'is') {
  const number = (value: number, digits = 2) => value.toLocaleString(locale.value, { minimumFractionDigits: digits === 2 ? 2 : 0, maximumFractionDigits: digits })
  const signed = (value: number) => `${value > 0 ? '+' : ''}${number(value)}`
  const percent = (value: number) => signed(value) + '%'
  const sign = (value: number | null) => value === null || Math.abs(value) < 1e-8
    ? '' : prefix + (value > 0 ? '-positive' : '-negative')
  return { number, percent, signed, sign }
}
