/** Each symbol owns its cooldown. The rule displays the latest time over all symbols. */
export function advanceTechnical(symbols, symbol, result, {through, cooldownMinutes, once, triggeredAt, evaluatedAt}) {
  if (result.through <= through) return
  let last = symbols[symbol]?.last_triggered ?? null
  const events = []
  for (const event of [...result.alerts].sort((a,b) => a.time - b.time)) {
    if (event.time <= through || event.time > result.through) continue
    if (last != null && event.time - last < cooldownMinutes * 60000) continue
    events.push(event)
    last = event.time
    if (once) break
  }
  const cursor = {through: result.through, seed_start: result.spec.seed_start, last_triggered: last,
    ...(result.checkpoint ? {checkpoint: result.checkpoint} : {})}
  const triggers = [triggeredAt, last, ...Object.values(symbols).map(entry => entry.last_triggered)].filter(Number.isFinite)
  const latest = triggers.length ? Math.max(...triggers) : null
  const evaluated = Number.isFinite(evaluatedAt) ? Math.max(result.through, evaluatedAt) : result.through
  return {events, cursor, latest, evaluated, enabled: !(once && events.length)}
}
