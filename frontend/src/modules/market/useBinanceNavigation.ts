import { computed, nextTick, ref, watch } from 'vue'
import type { useBinanceMarketPage } from './useBinanceMarketPage'
import type { useBinanceSelection } from './useBinanceSelection'
import type { useBinanceGroups } from './useBinanceGroups'
import { scoreSource, type BinanceInstrument, type BinanceMarketRow } from './binanceMarketShared'

type NavigationInputs = Pick<ReturnType<typeof useBinanceMarketPage>,
  'chartDialog' | 'marketFilter' | 'assetFilter' | 'query' | 'mode' | 'riseEnabled' | 'minRisePct' |
  'hideIlliquid' | 'sort' | 'openChart' | 'closeChart' | 'scorePriority' | 'showMetrics' | 'toItemKey' | 'linkKey'>

export function useBinanceNavigation(
  { chartDialog, marketFilter, assetFilter, query, mode, riseEnabled, minRisePct, hideIlliquid, sort,
    openChart, closeChart, scorePriority, showMetrics, toItemKey, linkKey }: NavigationInputs,
  { isSelected, isChosen, isCurrentChart, rowMarkets }: ReturnType<typeof useBinanceSelection>,
  { listRows, linkFilter, foldGroups, activeGroup, candidates }: Pick<ReturnType<typeof useBinanceGroups>,
    'listRows' | 'linkFilter' | 'foldGroups' | 'activeGroup' | 'candidates'>,
) {
  watch(assetFilter, () => {
    if (chartDialog.value.open && !listRows.value.some(isSelected)) closeChart()
  })
  watch(marketFilter, () => {
    if (!chartDialog.value.open) return
    const row = listRows.value.find(item => isChosen(item) || (item.alternate && isChosen(item.alternate)))
    if (row && (!isCurrentChart(row) || chartDialog.value.selectionKey)) openChart(row)
  })
  // Search, count and sort the whole market immediately. Mount additional rows
  // as the user scrolls so the initial render doesn't block chart interaction.
  const batchSize = 100
  const rowCount = ref(batchSize)
  const moreRows = ref<HTMLElement | null>(null)
  const renderedRows = computed(() => listRows.value.slice(0, rowCount.value))
  const listViewport = ref<HTMLElement | null>(null)
  const firstVisible = ref(0)
  function updateVisibleRow() {
    const viewport = listViewport.value
    const rows = viewport?.querySelector('tbody')?.rows
    if (!viewport || !rows?.length) return
    const top = viewport.getBoundingClientRect().top + (viewport.querySelector('thead')?.offsetHeight ?? 0)
    let start = 0, end = rows.length - 1
    while (start < end) {
      const mid = Math.floor((start + end) / 2)
      if (rows[mid].getBoundingClientRect().bottom <= top) start = mid + 1
      else end = mid
    }
    firstVisible.value = start
  }
  watch([query, mode, marketFilter, assetFilter, riseEnabled, minRisePct, hideIlliquid, sort, linkFilter, foldGroups, activeGroup], () => {
    firstVisible.value = 0
    rowCount.value = batchSize
    listViewport.value?.scrollTo(0, 0)
  })
  watch(moreRows, (target, _, onCleanup) => {
    if (!target) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) rowCount.value += batchSize
    }, { rootMargin: '800px 0px' })
    observer.observe(target)
    onCleanup(() => observer.disconnect())
  }, { flush: 'post' })

  const selectedIndex = computed(() => chartDialog.value.open ? listRows.value.findIndex(isSelected) : -1)
  if (chartDialog.value.open) {
    // A restored row can be outside the first batch or waiting for a score.
    const restored = chartDialog.value
    const stop = watch([selectedIndex, listViewport, chartDialog], async ([index, viewport, dialog]) => {
      if (dialog !== restored) return stop()
      if (index < 0 || !viewport) return
      stop()
      const item = listRows.value[index]
      if (index >= rowCount.value) rowCount.value = index + batchSize
      await nextTick()
      if (item && isSelected(item)) positionRow(item)
    }, { flush: 'post' })
  }
  watch(() => {
    const rows = listRows.value
    const visible = rows.slice(firstVisible.value, firstVisible.value + 20)
    if (selectedIndex.value >= 0) visible.unshift(rows[selectedIndex.value])
    const keys = visible.filter(row => row.scoreEligible).map(row => toItemKey(scoreSource(row)))
    return [...new Set(keys)].slice(0, 20).join(',')
  }, keys => { scorePriority.value = keys }, { immediate: true })
  function rowFor(item: BinanceMarketRow) {
    return listViewport.value?.querySelector<HTMLElement>(`[data-pair="${CSS.escape(toItemKey(item))}"]`)
  }
  // Keep the selected pair in place even when the compact rows have a different height.
  function positionRow(item: BinanceMarketRow, screenTop?: number, focus = false) {
    const viewport = listViewport.value
    const row = rowFor(item)
    if (!viewport || !row) return
    const viewportTop = viewport.getBoundingClientRect().top
    const top = row.getBoundingClientRect().top - viewportTop
    // The ranking header can wrap or shrink when opening/closing the chart;
    // keep the row at its old screen position, clamped to the new visible list.
    const target = screenTop === undefined ? top : screenTop - viewportTop
    const header = viewport.querySelector('thead')?.offsetHeight ?? 0
    viewport.scrollTop += top - Math.max(header, Math.min(target, viewport.clientHeight - row.offsetHeight))
    if (focus) row.querySelector('button')?.focus({ preventScroll: true })
  }
  function rowScreenTop(item: BinanceMarketRow) {
    return rowFor(item)?.getBoundingClientRect().top
  }
  async function selectRow(item: BinanceMarketRow, focus = true, venue: BinanceInstrument = item) {
    const screenTop = chartDialog.value.open ? undefined : rowScreenTop(item)
    // Previewing a peer changes the chart, but navigation still starts at the source row.
    const markets = rowMarkets(item)
    const selectionKey = markets.some(m => toItemKey(m) === toItemKey(venue))
      ? undefined : toItemKey(markets.find(isChosen) ?? item)
    if (!isCurrentChart(venue) || chartDialog.value.selectionKey !== selectionKey) openChart(venue, selectionKey)
    await nextTick()
    if (isSelected(item)) positionRow(item, screenTop, focus)
  }
  async function collapseChart() {
    const selected = listRows.value[selectedIndex.value]
    const screenTop = selected && rowScreenTop(selected)
    if (sort.value && sort.value.field !== 'price_change_pct') showMetrics.value = true
    closeChart()
    await nextTick()
    if (selected) positionRow(selected, screenTop, true)
    else listViewport.value?.focus({ preventScroll: true })
  }
  function moveSelection(step: number, focus = false) {
    const index = selectedIndex.value + step
    const item = listRows.value[index]
    if (!item) return
    if (index >= rowCount.value) rowCount.value = index + batchSize
    void selectRow(item, focus)
  }
  function onListKey(event: KeyboardEvent) {
    if (!chartDialog.value.open || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    moveSelection(event.key === 'ArrowDown' ? 1 : -1, true)
  }
  function onEscape(event: KeyboardEvent) {
    if (!chartDialog.value.open || event.defaultPrevented) return
    if ((event.target as HTMLElement).closest('input, select, textarea, .market-chart, [role="dialog"]')) return
    void collapseChart()
  }
  function selectGroup(id: string) {
    activeGroup.value = activeGroup.value === id ? '' : id
    if (activeGroup.value && chartDialog.value.open && !listRows.value.some(isSelected) && listRows.value.length)
      void selectRow(listRows.value[0], false)
  }
  function selectPeer(key: string | undefined, source?: BinanceMarketRow) {
    const peer = candidates.value.find(row => linkKey(row) === key)
    if (peer) void selectRow(source ?? listRows.value[selectedIndex.value] ?? peer, false, peer)
  }

  return {
    selectGroup, selectPeer, rowCount, moreRows, renderedRows, listViewport, updateVisibleRow, selectedIndex,
    selectRow, collapseChart, moveSelection, onListKey, onEscape,
  }
}
