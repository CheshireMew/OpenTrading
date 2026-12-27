import type { BinanceLinkageItemResponse, BinanceShockResponse } from './contracts'
import type { PaperRecord } from '../paper/records'

export type Linkage = BinanceLinkageItemResponse
export type FocusPeer = Linkage['peers'][number] | NonNullable<Linkage['shapes']>[number]
export type LinkMap = ReadonlyMap<string, Linkage>
export type LinkFilter = 'all' | 'weak' | 'independent'

export function followRate(shock: BinanceShockResponse) {
  return shock.events ? shock.followed / shock.events : null
}
export function highLink(item: Linkage) {
  return Math.abs(item.correlation) >= .7 || [item.up, item.down].some(s => s.events >= 10 && s.followed / s.events >= .8)
}
export function matchesLink(item: Linkage | undefined, filter: LinkFilter) {
  if (filter === 'all') return true
  if (!item || item.recent == null || Math.max(Math.abs(item.correlation), Math.abs(item.recent)) >= .3) return false
  return filter === 'weak' || (!Object.keys(item.links).length && [item.up, item.down].every(
    s => s.events >= 10 && s.followed / s.events < .7))
}

// A chain A-B-C is not a group if A and C do not move together. Form groups
// deterministically, then choose the first visible row in the user's sort.
export function linkedGroups(keys: string[], links: LinkMap, sides?: Map<string, number>) {
  const groups: string[][] = []
  for (const key of [...new Set(keys)].sort()) {
    const item = links.get(key)
    if (!item) continue
    const group = groups.find(members => members.every(other =>
      (item.links[other] ?? 0) * (sides?.get(key) ?? 1) * (sides?.get(other) ?? 1) > 0))
    if (group) group.push(key)
    else groups.push([key])
  }
  return groups.filter(group => group.length > 1)
}

export function isSimilarPeer(peer: Linkage['peers'][number]) {
  return peer.correlation >= .5 && (peer.recent ?? 0) >= .5
}

// Explore peers separately from stop-budget groups. Keep strong groups intact,
// then compare the remaining names with their closest peers in this shortlist.
export function focusGroups(keys: string[], links: LinkMap) {
  const strong = linkedGroups(keys, links)
  const taken = new Set(strong.flat())
  const similar = peerGroups(keys.filter(k => !taken.has(k)), links, item => item.peers.filter(isSimilarPeer))
  return [...strong.map(members => ({ members, strong: true })), ...similar]
}

export function shapeGroups(keys: string[], links: LinkMap) {
  return peerGroups(keys, links, item => item.shapes ?? [])
}

function peerGroups(keys: string[], links: LinkMap, peersFor: (item: Linkage) => FocusPeer[]) {
  const rest = new Set(keys.filter(k => links.has(k)))
  const edges = new Map<string, Map<string, number>>()
  for (const key of rest) edges.set(key, new Map())
  for (const key of rest) {
    for (const peer of peersFor(links.get(key)!)) {
      if (!rest.has(peer.key)) continue
      edges.get(key)!.set(peer.key, peer.correlation)
      edges.get(peer.key)!.set(key, peer.correlation)
    }
  }
  // Join the closest pair first. Every member must match every other member.
  const similar: string[][] = []
  const pairs = [...edges].flatMap(([a, peers]) => [...peers].filter(([b]) => a < b)
    .map(([b, score]) => ({ a, b, score })))
  pairs.sort((x, y) => y.score - x.score || x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
  for (const { a, b } of pairs) {
    if (!rest.has(a) || !rest.has(b)) continue
    const members = [a, b]
    for (const [key] of [...edges.get(a)!].sort(([x, v], [y, w]) => w - v || x.localeCompare(y))) {
      if (rest.has(key) && members.every(other => edges.get(other)!.has(key))) members.push(key)
    }
    for (const key of members) rest.delete(key)
    similar.push(members)
  }
  return similar.map(members => ({ members, strong: false }))
}

export function paperPositions(records: PaperRecord[]) {
  return records.flatMap(row => {
    const p = row.position
    if (row.mode !== 'paper' || row.state !== 'open' || !p || !/^binance:(spot|usdm):[\p{L}\p{N}_-]+USDT$/u.test(row.symbol.id)) return []
    const key = row.symbol.id.slice('binance:'.length)
    const factor = row.pointValue ?? 1
    // Resolve partial stops nearest first, clipping each to the remaining size.
    const stops = p.exits.filter(exit => exit.kind === 'sl').sort((a,b) => p.side * (b.price - a.price))
    let remaining = p.quantity, risk = 0
    for (const stop of stops) {
      const quantity = Math.min(remaining, stop.quantity ?? remaining)
      risk += Math.max(0, (p.price - stop.price) * p.side) * quantity * factor
      remaining -= quantity
    }
    return [{ key, side: p.side, units: p.side * p.quantity * factor, risk, covered: remaining < p.quantity,
      uncovered: remaining > p.quantity * 1e-9 }]
  })
}

export type Holding = ReturnType<typeof paperPositions>[number]
export function portfolio(positions: Holding[], links: LinkMap) {
  const holdings = positions.map(p => {
    const item = links.get(p.key)
    return { ...p, exposure: item ? p.units * item.price * item.beta : null }
  })
  const sides = new Map(holdings.map(h => [h.key, h.side]))
  const groups = linkedGroups(holdings.map(h => h.key), links, sides).map(keys => {
    const rows = holdings.filter(p => keys.includes(p.key))
    return { keys, risk: rows.reduce((s, p) => s + p.risk, 0), covered: rows.some(p => p.covered),
      uncovered: rows.some(p => p.uncovered) }
  })
  return { holdings, groups, exposure: holdings.reduce((s, h) => s + (h.exposure ?? 0), 0),
    missing: holdings.filter(h => h.exposure == null).length,
    covered: holdings.some(h => h.covered),
    risk: holdings.reduce((s, h) => s + h.risk, 0), uncovered: holdings.filter(h => h.uncovered).length }
}

// Positive correlation with a long and inverse correlation with a short
// both duplicate a proposed long. Do not infer a trade from the daily move.
export function overlaps(item: Linkage, positions: Holding[], side: number) {
  return positions.filter(p => (p.key === item.key ? 1 : item.links[p.key] ?? 0) * side * p.side > 0)
}
export const shortName = (key: string) => key.split(':').pop()!.replace(/USDT$/, '')
