// Display may retain a closed-session price; a current fill/trigger needs a
// recent observation. Never replace its source timestamp with request time.
export function freshObservation(observedAt: unknown, now = Date.now(), maxAge = 120_000) {
  return typeof observedAt === 'number' && Number.isFinite(observedAt) &&
    now - observedAt >= -5000 && now - observedAt <= maxAge
}

export function freshAlertQuote(quote: { id?: string; updated_at?: number }, now = Date.now()) {
  // These feeds explicitly carry a delayed source label. A new delayed sample
  // is usable for an alert; a previous closed session is still not a new sample.
  return freshObservation(quote.updated_at, now, /^(?:index:|fx:|commodity:|yahoo:(?:stock|etf):)/.test(quote.id??'') ? 20 * 60_000 : 120_000)
}
