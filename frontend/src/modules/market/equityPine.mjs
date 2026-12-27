import { runPineComputation } from '../chartWorkspace/pineComputation.mjs'
import { codeOnly } from '../chartWorkspace/pineCompatibility.mjs'
import { technicalAlertEvents } from '../chartWorkspace/technicalConditions.mjs'

// Work only with the scan's frozen snapshot. Cross-symbol / cross-period
// requests fail explicitly instead of issuing one remote request per product.
const options = { hash: async () => '' }
export async function prepareScreenScript(script) {
  const { metadata } = await runPineComputation({ ...script, request: script.settings, prepareOnly: true }, options)
  if (!['strategy', 'indicator'].includes(metadata.kind)) throw Error('请选择 Pine 指标或策略')
}

export async function evaluateScreenScript(script, snapshot) {
  const { symbol, timeframe, rows, step } = snapshot
  const bars = rows.map(([time, open, high, low, close, volume]) =>
    ({ time, open, high, low, close, volume, closeTime: time + step, closed: true }))
  const last = bars.at(-1)
  const result = await runPineComputation({
    ...script, symbol, bars, frozen: true, alertOnly: true, screenOnly: true,
    clock: last.closeTime, alertAfter: last.time,
    request: { ...script.settings, symbol: symbol.id, timeframe, start: bars[0].time, end: last.closeTime },
  }, options)
  const values = Object.fromEntries(Object.entries(result.lastPlots).map(([title, value]) => ['plot:' + title, value]))
  const kind = result.metadata.kind
  const events = technicalAlertEvents(result, bars, { kind }, last.time)
  if (kind === 'strategy') {
    values.position = Number.isFinite(result.position) ? result.position : null
    values.buy = Number(events.some(e => e.type === 'fill' && e.direction > 0))
    values.sell = Number(events.some(e => e.type === 'fill' && e.direction < 0))
  }
  const alerts = events.filter(e => e.type !== 'fill')
  if (alerts.length || /\b(?:alertcondition|alert)\s*\(/.test(codeOnly(script.source))) {
    values.alert = Number(alerts.length > 0)
    for (const alert of alerts) if (alert.title) values['alert:' + alert.title] = 1
  }
  return values
}
