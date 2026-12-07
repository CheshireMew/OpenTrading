const powers = n => 10n ** BigInt(n)
export const BOOK_GROUPINGS = [1, 5, 10, 50, 100]
export const BOOK_DISPLAY_INTERVALS = [500, 1000, 2000]
export { decimal as bookDecimal, fixed as bookDecimalString }
function decimal(value) {
  const text = String(value), match = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text)
  if (!match || text.length > 70) throw Error('Invalid book decimal')
  const exponent = Number(match[3] ?? 0), scale = (match[2]?.length ?? 0) - exponent
  if (Math.abs(exponent) > 30 || scale > 30) throw Error('Invalid book precision')
  let units = BigInt(match[1] + (match[2] ?? ''))
  if (scale < 0) units *= powers(-scale)
  return { units, scale: Math.max(0, scale) }
}
function fixed(units, scale) {
  const digits = units.toString().padStart(scale + 1, '0')
  return scale ? (digits.slice(0, -scale) + '.' + digits.slice(-scale)).replace(/\.?0+$/, '') : digits
}

export function parseBook(message, symbol) {
  if (!message || message.type !== 'snapshot' || message.symbol !== symbol || message.levels !== 20 || !/^\d{1,30}$/.test(message.sequence) || !Number.isFinite(message.received_at)) throw Error('Invalid book snapshot')
  const side = (rows, reverse) => {
    if (!Array.isArray(rows) || !rows.length || rows.length > 20) throw Error('Invalid book levels')
    let previous
    return rows.map(row => {
      if (!Array.isArray(row) || row.length !== 2 || row.some(value => typeof value !== 'string')) throw Error('Invalid book level')
      const [price, quantity] = row, p = Number(price), q = Number(quantity)
      decimal(price); decimal(quantity)
      if (!Number.isFinite(p) || !Number.isFinite(q) || p <= 0 || q <= 0 || previous !== undefined && (reverse ? p >= previous : p <= previous)) throw Error('Invalid book ordering')
      previous = p
      return { price, quantity }
    })
  }
  const bids = side(message.bids, true), asks = side(message.asks, false)
  if (Number(bids[0].price) >= Number(asks[0].price)) throw Error('Crossed book')
  return { symbol, sequence: message.sequence, receivedAt: message.received_at, bids, asks }
}

export function aggregateBook(book, tickSize, multiple = 1, quote = false) {
  if (!BOOK_GROUPINGS.includes(multiple)) throw Error('Invalid book grouping')
  const tick = decimal(tickSize)
  if (tick.units <= 0n) throw Error('Invalid price increment')
  const group = (rows, ask) => {
    const precision = Math.max(tick.scale, ...rows.map(row => decimal(row.price).scale))
    const step = tick.units * BigInt(multiple) * powers(precision - tick.scale), buckets = new Map()
    for (const row of rows) {
      const value = decimal(row.price), units = value.units * powers(precision - value.scale)
      const price = (ask ? (units + step - 1n) / step : units / step) * step
      const old = buckets.get(price) ?? { price: fixed(price, precision), quantity: 0, notional: 0, total: 0 }
      old.quantity += Number(row.quantity)
      // Amount uses the original quoted prices, not the rounded display bucket.
      old.notional += Number(row.price) * Number(row.quantity)
      buckets.set(price, old)
    }
    let total = 0
    return [...buckets.values()].sort((a, b) => ask ? Number(a.price) - Number(b.price) : Number(b.price) - Number(a.price)).map(row => ({ ...row, total: total += quote ? row.notional : row.quantity }))
  }
  const bids = group(book.bids, false), asks = group(book.asks, true)
  const bid = Number(book.bids[0].price), ask = Number(book.asks[0].price), mid = (ask + bid) / 2
  return { bids, asks, spread: ask - bid, spreadPercent: (ask - bid) / mid * 100, mid }
}

// Batch only the visible ladder. Execution consumers keep every source snapshot.
export function createBookDisplay({ publish, interval = 1000, now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  let pending, timer, paintedAt, paused = false
  const clear = () => {
    if (timer !== undefined) cancel(timer)
    timer = pending = paintedAt = undefined
  }
  const flush = () => {
    if (paused) return
    const value = pending
    if (timer !== undefined) cancel(timer)
    timer = pending = undefined
    if (!value) return
    paintedAt = value.status === 'live' && value.book ? now() : undefined
    publish(value)
  }
  const queue = () => {
    if (paused || !pending) return
    const elapsed = paintedAt === undefined ? interval : now() - paintedAt
    if (elapsed >= interval) flush()
    else if (timer === undefined) timer = schedule(flush, interval - elapsed)
  }
  const push = value => {
    if (value.status !== 'live' || !value.book) {
      clear()
      if (paused) pending = value
      else publish(value)
      return
    }
    pending = value
    queue()
  }
  const setPaused = value => {
    if (paused === value) return
    paused = value
    if (timer !== undefined) cancel(timer)
    timer = undefined
    if (!paused) flush()
  }
  const setInterval = value => {
    if (!Number.isFinite(value) || value <= 0) throw Error('Invalid book display interval')
    if (interval === value) return
    interval = value
    if (timer !== undefined) cancel(timer)
    timer = undefined
    queue()
  }
  return { push, clear, setPaused, setInterval }
}

export function connectOrderBook({ url, symbol, publish, socket = value => new WebSocket(value), now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  let current, retry, timeout, stopped = false, terminal = false, attempts = 0, sequence = -1n, previous
  const update = (status, book) => publish({ status, book, observedAt: now() })
  const connect = () => {
    if (stopped || terminal) return
    sequence = -1n; previous = undefined; update('connecting')
    const stream = current = socket(url)
    timeout = schedule(() => { if (current === stream && stream.readyState === 0) stream.close() }, 12000)
    stream.onmessage = event => {
      if (stopped || current !== stream) return
      try {
        const message = JSON.parse(event.data)
        if (message.symbol !== symbol) throw Error('Wrong book symbol')
        if (message.type === 'status') {
          if (!['connecting', 'reconnecting', 'unavailable'].includes(message.status)) throw Error('Invalid book state')
          sequence = -1n; previous = undefined; terminal = message.status === 'unavailable'; update(message.status)
          if (terminal) stream.close()
          return
        }
        const book = parseBook(message, symbol), next = BigInt(book.sequence)
        if (next < sequence) return
        if (next === sequence && previous) {
          if (JSON.stringify([book.bids,book.asks]) !== JSON.stringify([previous.bids,previous.asks])) throw Error('Conflicting book update')
          if (book.receivedAt <= previous.receivedAt) return
        }
        sequence = next; previous = book; attempts = 0; update('live', book)
      } catch { update('reconnecting'); stream.close() }
    }
    stream.onopen = () => { if (current === stream) cancel(timeout) }
    stream.onerror = () => stream.close()
    stream.onclose = () => {
      if (stopped || current !== stream) return
      cancel(timeout); current = undefined
      if (terminal) return
      update('reconnecting')
      retry = schedule(connect, Math.min(15000, 1000 * 2 ** Math.min(attempts++, 4)))
    }
  }
  connect()
  return () => { stopped = true; cancel(retry); cancel(timeout); const stream = current; current = undefined; stream?.close() }
}
