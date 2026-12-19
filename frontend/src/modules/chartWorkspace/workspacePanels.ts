import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { BOOK_GROUPINGS } from './orderBook.mjs'

export function useWorkspacePanels(deps: { dirty: () => void; resizeChart: () => void }) {
  const rightOpen = ref(true), rightWidth = ref(360), preferredHeight = ref(340), bottomTab = ref('')
  const tradingOpen = ref(false), bookOpen = ref(false), bookGrouping = ref(1), bookQuote = ref(false)
  const editorMounted = ref(false), testerMounted = ref(false), compactWorkspace = ref(false)
  const watchlistDrawerOpen = ref(false), maxBottomHeight = ref(700)
  const center = ref<HTMLElement>()
  let observer: ResizeObserver | undefined
  const bottomHeight = computed({
    get: () => Math.min(preferredHeight.value, maxBottomHeight.value),
    set: (height: number) => { preferredHeight.value = Math.max(180, Math.min(maxBottomHeight.value, height)) },
  })
  const watchlistVisible = computed(() => compactWorkspace.value ? watchlistDrawerOpen.value : rightOpen.value)
  const resizeChart = () => void nextTick(deps.resizeChart)
  let stopDrag: (() => void) | undefined
  function setWatchlistVisible(visible: boolean) {
    if (compactWorkspace.value) watchlistDrawerOpen.value = visible
    else rightOpen.value = visible
  }
  function toggleWatchlist() { setWatchlistVisible(!watchlistVisible.value) }
  function togglePanel(panel: typeof tradingOpen) {
    panel.value = !panel.value || !watchlistVisible.value
    if (panel.value) setWatchlistVisible(true)
  }
  const toggleTrading = () => togglePanel(tradingOpen)
  const toggleBook = () => togglePanel(bookOpen)
  function syncViewport() {
    compactWorkspace.value = window.innerWidth <= 950
    // The navigation and header heights vary with language and input device.
    // Reserve the chart region's 100px minimum inside the measured center.
    const available = center.value?.clientHeight
    if (available) maxBottomHeight.value = Math.max(180, available - 100)
    if (!compactWorkspace.value) watchlistDrawerOpen.value = false
  }
  function resize(start: PointerEvent, update: (dx: number, dy: number) => void) {
    stopDrag?.()
    const x = start.clientX, y = start.clientY
    const move = (event: PointerEvent) => update(event.clientX - x, event.clientY - y)
    const stop = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', stop); stopDrag = undefined; deps.dirty() }
    stopDrag = stop
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop, { once: true })
    start.preventDefault()
  }
  function resizeRight(event: PointerEvent) { const width = rightWidth.value; resize(event, dx => { rightWidth.value = Math.max(320, Math.min(520, width - dx)) }) }
  function resizeBottom(event: PointerEvent) { const height = bottomHeight.value; resize(event, (_, dy) => { bottomHeight.value = height - dy }) }
  const toggleBottom = (tab: string) => { bottomTab.value = bottomTab.value === tab ? '' : tab }
  function snapshot() { return { rightWidth: rightWidth.value, rightOpen: rightOpen.value, bottomHeight: preferredHeight.value, tradingOpen: tradingOpen.value,
    bookOpen: bookOpen.value, bookGrouping: bookGrouping.value, bookQuote: bookQuote.value, bottomTab: bottomTab.value } }
  function restore(data: Record<string, any>) {
    rightWidth.value = Math.max(320, Math.min(520, data.rightWidth ?? 360))
    rightOpen.value = data.rightOpen ?? true
    preferredHeight.value = Math.max(180, data.bottomHeight ?? 340)
    tradingOpen.value = data.tradingOpen === true
    bookOpen.value = data.bookOpen === true
    bookGrouping.value = BOOK_GROUPINGS.includes(data.bookGrouping) ? data.bookGrouping : 1
    bookQuote.value = data.bookQuote === true
    bottomTab.value = ['', 'editor', 'tester', 'paper', 'logs'].includes(data.bottomTab) ? data.bottomTab : ''
  }
  watch(bottomTab, value => { if (value === 'editor') editorMounted.value = true; if (value === 'tester') testerMounted.value = true; resizeChart() })
  watch(maxBottomHeight, resizeChart)
  watch([rightOpen, rightWidth, preferredHeight, tradingOpen, bookOpen, bookGrouping, bookQuote, bottomTab], () => { deps.dirty(); resizeChart() })
  onMounted(() => {
    syncViewport()
    if (center.value) {
      observer = new ResizeObserver(syncViewport)
      observer.observe(center.value)
    }
    window.addEventListener('resize', syncViewport)
  })
  onBeforeUnmount(() => { observer?.disconnect(); stopDrag?.(); window.removeEventListener('resize', syncViewport) })
  return { center, rightOpen, rightWidth, bottomHeight, bottomTab, tradingOpen, bookOpen, bookGrouping, bookQuote, editorMounted, testerMounted, compactWorkspace,
    watchlistDrawerOpen, maxBottomHeight, watchlistVisible,
    toggleWatchlist, toggleTrading, toggleBook, toggleBottom, resizeRight, resizeBottom, snapshot, restore }
}
