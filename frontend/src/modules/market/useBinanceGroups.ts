import { useI18n } from 'vue-i18n'
import type { useBinanceMarketPage } from './useBinanceMarketPage'
import { computed, ref, watch } from 'vue'
import { rememberPreferences } from '@/composables/rememberPreferences'
import type { BinanceMarketRow } from './binanceMarketShared'
import type { useBinanceSelection } from './useBinanceSelection'
import { followRate, highLink, focusGroups, isSimilarPeer, matchesLink, overlaps, shapeGroups, shortName, type FocusPeer, type LinkFilter } from './binanceLinkage'

type GroupInputs = Pick<ReturnType<typeof useBinanceMarketPage>,
  'linkage' | 'mode' | 'assetFilter' | 'query' | 'filteredItems' | 'linkFor' | 'linkKey' | 'formatTime' |
  'focusLinks' | 'focusFailed' | 'focusKeys' | 'focusPending' | 'positions'>

export function useBinanceGroups(
  { linkage, mode, assetFilter, query, filteredItems, linkFor, linkKey, formatTime,
    focusLinks, focusFailed, focusKeys, focusPending, positions }: GroupInputs,
  { rowMarkets, isSelected }: Pick<ReturnType<typeof useBinanceSelection>, 'rowMarkets' | 'isSelected'>,
) {
  const { t } = useI18n()
  const filtersOpen = ref(false)
  const linkOptions = ['all', 'weak', 'independent'] as const
  const linkFilter = ref<LinkFilter>('all')
  const foldGroups = ref(false)
  const groupModes = ['shape', 'sync'] as const
  const groupMode = ref<typeof groupModes[number]>('shape')
  rememberPreferences('binance-market-view', { filtersOpen, linkFilter, foldGroups, groupMode }, {
    linkFilter: value => linkOptions.includes(value),
    groupMode: value => groupModes.includes(value),
  })
  const { items: links, pending: linkPending, insufficient, failed: linkFailed, asOf } = linkage
  const linkTime = computed(() => asOf.value ? formatTime(asOf.value) : '')
  const inFocus = computed(() => mode.value === 'focus' && assetFilter.value !== 'tradfi')
  const statusHeading = computed(() => !inFocus.value ? t('binanceMarket.columns.status')
    : t(groupMode.value === 'shape' ? 'linkage.shapePeers' : 'linkage.closest'))
  const candidates = computed(() => {
    const search = query.value.trim().toUpperCase()
    const matches = search ? filteredItems.value.filter(item => rowMarkets(item).some(venue => venue.symbol.toUpperCase().includes(search))) : filteredItems.value
    if (assetFilter.value === 'tradfi' || linkFilter.value === 'all') return matches
    // A partial matrix can identify a strong pair, but cannot yet rule one out.
    if (linkFilter.value === 'independent' && (linkPending.value || !asOf.value)) return []
    return matches.filter(item => matchesLink(linkFor(item), linkFilter.value))
  })
  const activeGroup = ref('')
  const candidateKeys = computed(() => new Set(candidates.value.filter(linkFor).map(linkKey)))
  const groupSets = computed(() => {
    if (!inFocus.value) return { shape: [], sync: [] }
    const keys = [...candidateKeys.value]
    return { shape: shapeGroups(keys, focusLinks.value), sync: focusGroups(keys, focusLinks.value) }
  })
  watch(groupMode, () => { activeGroup.value = '' })
  const groups = computed(() => {
    return groupSets.value[groupMode.value].map(({ members, strong }, i) => ({
      id: [...members].sort().join(','), members, strong, names: members.map(shortName).join(' · '),
      label: t(groupMode.value === 'shape' ? 'linkage.shapeGroup' : strong ? 'linkage.strongGroup' : 'linkage.similarGroup', { index: i + 1 }),
    }))
  })
  watch(groups, next => {
    if (activeGroup.value && !next.some(g => g.id === activeGroup.value)) activeGroup.value = ''
  })
  function focusPeers(key: string): FocusPeer[] {
    const item = focusLinks.value.get(key)
    if (!item || !candidateKeys.value.has(key)) return []
    const peers = groupMode.value === 'shape' ? item.shapes ?? [] : item.peers.filter(isSimilarPeer)
    return peers.filter(peer => candidateKeys.value.has(peer.key))
  }
  const groupSummary = computed(() => {
    if (focusPending.value && !groups.value.length) return t('linkage.comparing')
    if (groups.value.length) return t('linkage.groupCount', { n: groups.value.length, total: groupIndex.value.size })
    if (focusKeys.value.some(key => focusFailed.value.has(key))) return t('linkage.failed')
    if (candidateKeys.value.size < 2) return t('linkage.tooFew')
    return t('linkage.noGroups')
  })
  function toggleFold() {
    foldGroups.value = Boolean(activeGroup.value) || !foldGroups.value
    activeGroup.value = ''
  }
  function showAllGroups() {
    foldGroups.value = false
    activeGroup.value = ''
  }
  const groupIndex = computed(() => {
    const map = new Map<string, number>()
    groups.value.forEach((group, i) => group.members.forEach(k => map.set(k, i)))
    return map
  })
  const listRows = computed(() => {
    const group = groups.value.find(g => g.id === activeGroup.value)
    if (group) return candidates.value.filter(row => group.members.includes(linkKey(row)))
    if (!foldGroups.value || !groups.value.length) return candidates.value
    const selected = candidates.value.find(isSelected)
    const keep = new Set<number>()
    const current = selected && groupIndex.value.get(linkKey(selected))
    if (current != null) keep.add(current)
    return candidates.value.filter(row => {
      const i = groupIndex.value.get(linkKey(row))
      if (i == null || row === selected) return true
      if (keep.has(i)) return false
      keep.add(i)
      return true
    })
  })
  const accessible = computed(() => new Set(candidates.value.map(linkKey)))
  function linkStatus(row: BinanceMarketRow) {
    const key = linkKey(row)
    if (linkFailed.value.has(key) || (inFocus.value && focusFailed.value.has(key))) return t('linkage.failed')
    if (insufficient.value.has(key)) return t('linkage.insufficient')
    return t('linkage.loading')
  }
  const linkInfo = computed(() => {
    const text = new Map<string, { high: boolean; label: string; hint: string; peerKey?: string; peerHint: string; group?: typeof groups.value[number]; overlap: string }>()
    for (const item of links.value.values()) {
      const key = item.key
      const i = groupIndex.value.get(key)
      const group = i == null ? undefined : groups.value[i]
      const conflicts = [1,-1].flatMap(side => {
        const same = overlaps(item, positions.value, side)
        return same.length ? [t(side === 1 ? 'linkage.longOverlap' : 'linkage.shortOverlap',
          { names: same.map(p => shortName(p.key) + ' ' + t(p.side === 1 ? 'linkage.long' : 'linkage.short')).join('、') })] : []
      })
      const follows = (s: typeof item.up) => s.events >= 10 ? Math.round(followRate(s)! * 100) + '%' : '—'
      const down = t('linkage.followDown', { rate: follows(item.down) })
      const up = t('linkage.followUp', { rate: follows(item.up) })
      const hint = [key.split(':')[1] + ' · ' + t('binanceMarket.market.' + key.split(':')[0]) + ' · ' + linkTime.value,
        t('linkage.summary', { week: item.correlation.toFixed(2), day: item.recent?.toFixed(2) ?? '—', beta: item.beta.toFixed(2) }),
        down + ' · ' + up, t('linkage.warnRule'), ...conflicts].join('\n')
      const peer = inFocus.value ? focusPeers(key)[0] : undefined
      const label = peer ? shortName(peer.key) + ' · ' + peer.correlation.toFixed(2) : ''
      text.set(key, { hint, high: key !== 'usdm:BTCUSDT' && highLink(item),
        label, group, peerKey: peer?.key,
        peerHint: [label && statusHeading.value + ' · ' + label, group?.names, ...conflicts].filter(Boolean).join('\n'),
        overlap: conflicts.join(' · ') })
    }
    return text
  })
  const info = (row: BinanceMarketRow) => linkFor(row) && linkInfo.value.get(linkKey(row))

  return {
    filtersOpen, linkOptions, linkFilter, foldGroups, groupModes, groupMode, links, linkPending, linkFailed,
    linkTime, inFocus, statusHeading, candidates, activeGroup, groupSets, groups, focusPeers, groupSummary,
    toggleFold, showAllGroups, listRows, accessible, linkStatus, info,
  }
}
