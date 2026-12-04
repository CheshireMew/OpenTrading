import { validateNativeFootprint } from './footprint.mjs'

const DAY = 86400000
export const PROFILE_TRADE_LIMIT = 200000
export const profileTradeLimit = value => Math.max(1, Math.min(3000000, Math.floor(Number(value) || PROFILE_TRADE_LIMIT)))

export function tradeProfileTarget(bars, { end, cutoff = Infinity, rows = 160, developing = false }) {
  const selected = bars.filter(bar => Number.isFinite(bar.time) && (bar.time < cutoff || bar.firstTradeId != null && bar.time === cutoff) && Number.isFinite(bar.low) && Number.isFinite(bar.high))
  if (!selected.length) return
  let low = Infinity, high = -Infinity
  for (const bar of selected) { low = Math.min(low, bar.low); high = Math.max(high, bar.high) }
  const windows = [], anchors = []
  const append = (window, bar) => { windows.push({ ...window, key: 'profile:' + windows.length }); anchors.push({ time: bar.time, key: bar.key }) }
  for (const bar of selected) {
    const close = end(bar)
    if (bar.firstTradeId != null && bar.lastTradeId != null) {
      append({ time: bar.time, closeTime: Math.max(bar.time, close), firstTradeId: bar.firstTradeId, lastTradeId: bar.lastTradeId }, bar)
    } else {
      for (let from = bar.time; from < close && from < cutoff;) {
        const to = Math.min(close, (Math.floor(from / DAY) + 1) * DAY)
        append({ time: from, closeTime: to }, bar); from = to
      }
    }
  }
  if (!windows.length) return
  if (windows.length > 8000) throw Error('profileTradesRangeTooLarge')
  return { windows, anchors, low, high, rows: Math.max(1, Math.min(500, Math.round(rows))), developing, cutoff }
}

function finish(rows, step, fraction) {
  if (!rows.length) return
  let total = 0, maxVolume = 0, poc = 0
  for (const [index, row] of rows.entries()) {
    const amount = row.up + row.down; total += amount
    if (amount > maxVolume) { maxVolume = amount; poc = index }
  }
  if (!(total > 0)) return
  let vaFrom = poc, vaTo = poc, amount = maxVolume
  const target = total * Math.max(0, Math.min(1, fraction))
  while (amount < target && (vaFrom > 0 || vaTo < rows.length - 1)) {
    const below = vaFrom > 0 ? rows[vaFrom - 1].up + rows[vaFrom - 1].down : -1
    const above = vaTo < rows.length - 1 ? rows[vaTo + 1].up + rows[vaTo + 1].down : -1
    if (above >= below) { vaTo++; amount += above } else { vaFrom--; amount += below }
  }
  return { rows, rowHeight: step, total, maxVolume, poc, vaFrom, vaTo }
}

/** Exact exchange price buckets; no candle range spreading or price-direction proxy. */
export function buildTradeVolumeProfile(footprints, anchors, valueArea = 0.7, developing = false) {
  if (!footprints.length) return
  const step = footprints[0].rowSize, slots = new Map()
  for (const value of footprints) {
    validateNativeFootprint(value)
    if (!value.complete || Math.abs(value.rowSize - step) > step * 1e-10) throw Error('profileTradesPartial')
    for (const row of value.rows) {
      const index = Math.round(row.price / step), old = slots.get(index) ?? { price: row.price, up: 0, down: 0 }
      if(Math.abs(row.price-index*step)>Math.max(step*1e-7,Math.abs(row.price)*Number.EPSILON*8))throw Error('profileTradesInvalid')
      old.up += row.buyVolume; old.down += row.sellVolume; slots.set(index, old)
    }
  }
  if (!slots.size) return
  const minimum = Math.min(...slots.keys()), maximum = Math.max(...slots.keys())
  if (maximum - minimum > 10000) throw Error('profileTradesRangeTooLarge')
  const rows = Array.from({ length: maximum - minimum + 1 }, (_, index) => ({ price: (minimum + index) * step, up: 0, down: 0 }))
  for (const [slot, row] of slots) { rows[slot - minimum].up = row.up; rows[slot - minimum].down = row.down }
  const profile = finish(rows, step, valueArea)
  if (!profile) return
  const developingPoc = [], developingVaHigh = [], developingVaLow = []
  if (developing) {
    const cumulative = rows.map(row => ({ ...row, up: 0, down: 0 }))
    for (const [index, value] of footprints.entries()) {
      for (const row of value.rows) { const bucket = cumulative[Math.round(row.price / step) - minimum]; bucket.up += row.buyVolume; bucket.down += row.sellVolume }
      const next = anchors[index + 1], anchor = anchors[index]
      if (!anchor || next && next.time === anchor.time && next.key === anchor.key) continue
      const snapshot = finish(cumulative, step, valueArea)
      if (snapshot) {
        developingPoc.push({ ...anchor, barKey: anchor.key, price: cumulative[snapshot.poc].price + step / 2 })
        developingVaHigh.push({ ...anchor, barKey: anchor.key, price: cumulative[snapshot.vaTo].price + step })
        developingVaLow.push({ ...anchor, barKey: anchor.key, price: cumulative[snapshot.vaFrom].price })
      }
    }
  }
  return { profile, developingPoc, developingVaHigh, developingVaLow }
}

export function createTradeVolumeProfiles({ resolve, request, active = () => true, changed = () => {}, now = Date.now }) {
  const entries = new Map()
  let disposed = false
  const release = entry => { clearTimeout(entry.timer); entry.timer = undefined; entry.abort?.abort(); entry.abort = undefined }
  const notify = () => { if (!disposed) changed() }
  function schedule(entry) {
    if (disposed || !active() || entry.timer || entry.abort || entry.terminal) return
    entry.timer = setTimeout(() => { entry.timer = undefined; void load(entry) }, Math.max(120, entry.retryAt - now(), entry.refreshAt - now()))
  }
  async function load(entry) {
    if (disposed || !active() || entry.abort) return
    const abort = entry.abort = new AbortController(), target = entry.target
    entry.status = 'loading'; notify()
    try {
      const info = await resolve(target.symbol)
      if (abort.signal.aborted || !active() || disposed) return
      if (info.exchange !== 'binance' || info.market !== 'spot') { entry.status = 'unsupported'; entry.terminal = true; return }
      const tick = Number(info.metadata?.mintick)
      if (!(tick > 0)) throw Error('profileTradesInvalid')
      const ticks = Math.max(1, Math.ceil((target.high - target.low) / (target.rows * tick)))
      if (ticks > 1000000000) throw Error('profileTradesRangeTooLarge')
      const footprints = []; let remaining = target.maxTrades
      // Keep the existing API's bounded batches and one total trade budget.
      for (let index = 0; index < target.windows.length; index += 120) {
        if (remaining < 1) throw Error('profileTradesPartial')
        const windows = target.windows.slice(index, index + 120)
        const result = await request({ symbol: info.id, windows, ticks_per_row: ticks, max_ticks: remaining,
          ...(Number.isFinite(target.cutoff) ? { cutoff: target.cutoff } : {}), include_session: false }, abort.signal)
        if (abort.signal.aborted || disposed || !active()) return
        if (result.symbol?.id !== info.id || result.footprints?.length !== windows.length) throw Error('profileTradesInvalid')
        for (const [offset, value] of result.footprints.entries()) {
          validateNativeFootprint(value)
          const window = windows[offset]
          if (value.key !== window.key || value.time !== window.time || value.closeTime !== window.closeTime || Math.abs(value.rowSize - tick * ticks) > tick * ticks * 1e-10) throw Error('profileTradesInvalid')
          if (!value.complete) throw Error('profileTradesPartial')
          remaining -= value.tradeCount
          if (remaining < 0) throw Error('profileTradesPartial')
          footprints.push(value)
        }
      }
      entry.result = buildTradeVolumeProfile(footprints, target.anchors, target.valueArea, target.developing)
      entry.status = entry.result ? 'ready' : 'empty'; entry.retryAt = 0; entry.terminal = !target.live
      entry.refreshAt = now() + 2000
    } catch (error) {
      if (!abort.signal.aborted && !disposed) {
        entry.result = undefined
        const reason = error instanceof Error ? error.message : ''
        entry.status = reason === 'profileTradesPartial' ? 'partial' : reason === 'profileTradesRangeTooLarge' ? 'range' : 'error'
        entry.retryAt = now() + 10000
        entry.terminal = entry.status === 'partial' || entry.status === 'range'
      }
    } finally {
      if (entry.abort === abort) { entry.abort = undefined; notify(); if (target.live) schedule(entry) }
    }
  }
  return {
    read(id, target) {
      if (disposed || !active() || !target) return
      const effectiveCutoff=Math.min(target.cutoff,target.windows[target.windows.length-1].closeTime)
      const identity = JSON.stringify([target.symbol, target.windows.map((window,index) => [window.time, target.live && index===target.windows.length-1 ? undefined : window.closeTime, window.firstTradeId, target.live && index===target.windows.length-1 ? undefined : window.lastTradeId]), target.rows, target.maxTrades, target.valueArea, target.developing, target.live ? undefined : effectiveCutoff])
      let entry = entries.get(id)
      if (!entry || entry.identity !== identity) {
        if (entry) release(entry)
        entry = { identity, target, status: 'loading', result: undefined, retryAt: 0, refreshAt: 0, terminal: false }
        entries.set(id, entry)
      }
      entry.target = target
      schedule(entry)
      return entry.result
    },
    state: id => entries.get(id)?.status ?? 'loading',
    drop(id) { const entry = entries.get(id); if (entry) release(entry); entries.delete(id) },
    pause() { for (const entry of entries.values()) release(entry) },
    resume() { for (const entry of entries.values()) { entry.retryAt = 0; if (entry.status === 'error') entry.terminal = false; schedule(entry) } },
    dispose() { disposed = true; for (const entry of entries.values()) release(entry); entries.clear() },
  }
}
