import type { Vela, SerializedDrawing } from '@luxalgo/vela'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { drawingDisplay } from './drawingDisplay'
import { setWorkspaceIndicatorsHidden, workspaceIndicatorsHidden } from './indicatorVisibility'
import { WorkspaceRenderer } from './chartPresentation'
import { getLocalStorage } from '@/utils/storage'
import { h, render } from 'vue'
import IconZoomIn from '@tabler/icons-vue/icons/IconZoomIn'
import IconLock from '@tabler/icons-vue/icons/IconLock'
import IconEye from '@tabler/icons-vue/icons/IconEye'
import IconTrash from '@tabler/icons-vue/icons/IconTrash'
import IconChevronRight from '@tabler/icons-vue/icons/IconChevronRight'

const glyphs = {
  zoom: IconZoomIn,
  lock: IconLock,
  eye: IconEye,
  remove: IconTrash,
  arrow: IconChevronRight,
}
const svg = (name: keyof typeof glyphs) => {
  const host = document.createElement('div')
  render(h(glyphs[name], { size: '24', stroke: '1.25', style: { strokeWidth: 1.25 }, 'aria-hidden': 'true', 'data-cw-drawing-icon': name }), host)
  const markup = host.innerHTML
  render(null, host)
  return markup
}
const STORAGE_KEY = 'opentrading.chart.remove-locked-drawings'
type HideMode = 'drawings' | 'indicators' | 'all'

export function installDrawingToolbarUtilities(host: HTMLElement, workspace: () => VelaWorkspace | undefined, dirty: () => void = () => {}) {
  let toolbar: HTMLElement | null = null, menu: HTMLElement | undefined, menuOwner: HTMLButtonElement | undefined
  let zoom: HTMLButtonElement | undefined, lock: HTMLButtonElement | undefined, hide: HTMLButtonElement | undefined, remove: HTMLButtonElement | undefined
  let zoomArmed = false, hideMode: HideMode = 'drawings', alwaysRemoveLocked = false
  let drag: { pointer: number; chart: Vela; first: { time: number; price: number; paneId: string }; x: number; y: number; box: HTMLDivElement } | undefined
  const added: HTMLElement[] = []
  const charts = new Map<Vela, (() => void)[]>()
  const active = () => workspace()?.active?.chart
  let activeChart = active()
  try { alwaysRemoveLocked = getLocalStorage()?.getItem(STORAGE_KEY) === 'true' } catch { /* Use the default when storage is unavailable. */ }
  const closeMenu = (focus = false) => {
    menu?.remove(); menu = undefined
    menuOwner?.setAttribute('aria-expanded', 'false')
    if (focus) menuOwner?.focus()
    menuOwner = undefined
  }
  const refresh = () => {
    const chart = active(), display = chart && drawingDisplay(chart)
    const indicatorsHidden = chart && workspaceIndicatorsHidden(chart)
    lock?.setAttribute('aria-pressed', String(display?.locked ?? false))
    lock?.setAttribute('data-active', display?.locked ? '1' : '')
    hide?.setAttribute('aria-pressed', String(display?.hidden || indicatorsHidden || false))
    hide?.setAttribute('data-active', display?.hidden || indicatorsHidden ? '1' : '')
    zoom?.setAttribute('aria-pressed', String(zoomArmed))
    zoom?.setAttribute('data-active', zoomArmed ? '1' : '')
  }
  const cancelZoom = () => {
    const previous = drag; drag = undefined
    previous?.box.remove()
    if (previous && host.hasPointerCapture(previous.pointer)) host.releasePointerCapture(previous.pointer)
    zoomArmed = false; delete host.dataset.cwZoom; refresh()
  }
  const chooseHide = (mode: HideMode, hidden: boolean) => {
    const chart = active(), display = chart && drawingDisplay(chart)
    if (!chart || !display) return
    hideMode = mode
    display.apply({ hidden: hidden && mode !== 'indicators', locked: display.locked })
    setWorkspaceIndicatorsHidden(chart, hidden && mode !== 'drawings')
    dirty(); refresh()
  }
  const showMenu = (owner: HTMLButtonElement, kind: 'hide' | 'remove') => {
    if (menuOwner === owner) { closeMenu(); return }
    closeMenu(); cancelZoom()
    const chart = active()
    if (!chart || !toolbar) return
    const popup = document.createElement('div'); popup.className = 'vela-dtb-flyout cw-drawing-utility-menu'
    popup.setAttribute('role', 'menu')
    popup.setAttribute('aria-label', kind === 'hide' ? 'Hide options' : 'Remove objects')
    const style = getComputedStyle(toolbar)
    for (const name of ['--vela-fg', '--vela-fg-muted', '--vela-surface-elev', '--vela-border', '--vela-hover-strong', '--vela-shadow'])
      popup.style.setProperty(name, style.getPropertyValue(name))
    const item = (label: string, action: () => void, count?: number) => {
      const node = document.createElement('button'); node.type = 'button'; node.setAttribute('role', 'menuitem')
      const text = document.createElement('span'); text.textContent = label; node.append(text)
      if (count !== undefined) { const badge = document.createElement('span'); badge.className = 'cw-drawing-object-count'; badge.textContent = String(count); node.append(badge) }
      node.addEventListener('click', () => { action(); closeMenu(true); refresh() }); popup.append(node)
    }
    if (kind === 'hide') {
      for (const [mode, label] of [['drawings', 'Hide drawings'], ['indicators', 'Hide indicators'], ['all', 'Hide all']] as const)
        item(label, () => chooseHide(mode, true))
    } else {
      const candidates = (): SerializedDrawing[] => chart.drawings.all().filter(drawing => alwaysRemoveLocked || !drawing.locked && !drawingDisplay(chart)?.locked)
      const drawings = candidates().length, indicators = chart.indicators().length
      const removeObjects = (drawings: boolean, indicators: boolean) => {
        if (drawings) chart.drawings.removeMany(candidates().map(drawing => drawing.id))
        if (indicators) for (const handle of chart.indicators()) handle.remove()
        dirty()
      }
      item('Remove drawings', () => removeObjects(true, false), drawings)
      item('Remove indicators', () => removeObjects(false, true), indicators)
      item('Remove drawings & indicators', () => removeObjects(true, true), drawings + indicators)
      const divider = document.createElement('div'); divider.className = 'cw-drawing-menu-divider'; popup.append(divider)
      const label = document.createElement('label'), input = document.createElement('input'), text = document.createElement('span')
      input.type = 'checkbox'; input.checked = alwaysRemoveLocked; text.textContent = 'Always remove locked drawings'
      input.addEventListener('change', () => {
        alwaysRemoveLocked = input.checked
        try { getLocalStorage()?.setItem(STORAGE_KEY, String(alwaysRemoveLocked)) } catch { /* The current session preference still applies. */ }
        closeMenu(); showMenu(owner, 'remove')
      })
      label.append(input, text); popup.append(label)
    }
    const rect = owner.getBoundingClientRect(), barRect = toolbar.getBoundingClientRect()
    toolbar.parentElement!.append(popup)
    popup.style.left = Math.max(4, Math.min(barRect.right, innerWidth - popup.offsetWidth - 4)) + 'px'
    popup.style.top = Math.max(4, Math.min(rect.top, innerHeight - popup.offsetHeight - 4)) + 'px'
    menu = popup; menuOwner = owner; owner.setAttribute('aria-expanded', 'true')
    popup.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true); return }
      const items = [...popup.querySelectorAll<HTMLButtonElement>('button')], index = items.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'ArrowDown' ? (index + 1) % items.length : event.key === 'ArrowUp' ? (index + items.length - 1) % items.length : -1
      if (next >= 0) { event.preventDefault(); items[next]?.focus() }
    })
    popup.querySelector('button')?.focus()
  }
  const make = (label: string, glyph: keyof typeof glyphs, action: () => void, id: string) => {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'vela-dtb-btn cw-drawing-utility'
    button.setAttribute('aria-label', label); button.title = label; button.dataset.cwDrawingAction = id
    button.innerHTML = `<span class="vela-dtb-hit">${svg(glyph)}</span>`
    button.addEventListener('click', action)
    return button
  }
  const attach = () => {
    const bar = host.querySelector<HTMLElement>('.vela-ws-toolbar .vela-dtb') ?? host.querySelector<HTMLElement>('.vela-dtb')
    if (bar?.dataset.collapsed === '1') bar.querySelector<HTMLButtonElement>('.vela-dtb-collapse')?.click()
    if (!bar || bar === toolbar && zoom?.parentElement === bar) return
    closeMenu()
    if (bar !== toolbar) cancelZoom()
    added.splice(0).forEach(node => node.remove())
    toolbar = bar; bar.dataset.cwUtilities = ''
    zoom = make('Zoom in', 'zoom', () => {
      if (zoomArmed) { cancelZoom(); return }
      closeMenu(); const chart = active(); chart?.drawings.setTool(null).setMode(null)
      zoomArmed = true; host.dataset.cwZoom = ''; refresh()
    }, 'zoom')
    const eraser = bar.querySelector('.vela-dtb-eraser')
    if (eraser) eraser.before(zoom); else bar.append(zoom)
    lock = make('Lock all drawings', 'lock', () => {
      const chart = active(), display = chart && drawingDisplay(chart)
      if (display) { display.apply({ hidden: display.hidden, locked: !display.locked }); dirty(); refresh() }
    }, 'lock')
    hide = make('Hide drawings', 'eye', () => {
      const chart = active(), display = chart && drawingDisplay(chart)
      if (chart && display) chooseHide(hideMode, !(display.hidden || workspaceIndicatorsHidden(chart)))
    }, 'hide')
    const hideCell = document.createElement('div'); hideCell.className = 'vela-dtb-cell cw-drawing-utility-cell'
    hide.classList.replace('vela-dtb-btn', 'vela-dtb-icon'); hideCell.append(hide)
    const arrow = document.createElement('button'); arrow.type = 'button'; arrow.className = 'vela-dtb-arrow'
    arrow.setAttribute('aria-label', 'Hide options'); arrow.setAttribute('aria-haspopup', 'menu'); arrow.setAttribute('aria-expanded', 'false')
    arrow.innerHTML = `<span class="vela-dtb-hit vela-dtb-hit--arrow">${svg('arrow')}</span>`
    arrow.addEventListener('click', () => showMenu(arrow, 'hide'))
    arrow.addEventListener('keydown', e => { if (e.key === 'ArrowDown') { e.preventDefault(); showMenu(arrow, 'hide') } })
    hideCell.append(arrow)
    const divider = document.createElement('div'); divider.className = 'cw-drawing-menu-divider'
    remove = make('Remove objects', 'remove', () => showMenu(remove!, 'remove'), 'remove')
    remove.setAttribute('aria-haspopup', 'menu'); remove.setAttribute('aria-expanded', 'false')
    const stay = bar.querySelector('.vela-dtb-stay')
    if (stay) stay.after(lock, hideCell, divider, remove); else bar.append(lock, hideCell, divider, remove)
    added.push(zoom, lock, hideCell, divider, remove); refresh()
  }
  const observe = () => observer.observe(host, { childList: true, subtree: true })
  const observer = new MutationObserver(() => { observer.disconnect(); attach(); observe() })
  attach(); observe()
  const outside = (event: PointerEvent) => {
    if (!zoomArmed || event.button !== 0 || !(event.target instanceof Node)) return
    const chart = active(), cell = workspace()?.cells().find(cell => cell.chart === chart)
    const plot = cell && WorkspaceRenderer.forHost(cell.host)?.cursorSurface?.plot
    // Vela's input surface can receive the pointer itself while its canvas has
    // pointer-events:none. Test the plot region, rather than the target tag.
    if (!plot?.contains(event.target)) return
    if (event.target instanceof Element && event.target.closest('button,input,select,textarea,a,[role=button],[role=dialog],[role=toolbar],[contenteditable]')) return
    const first = chart && drawingDisplay(chart)?.pointAt(event.clientX, event.clientY)
    if (!chart || !first) return
    event.preventDefault(); event.stopImmediatePropagation()
    const box = document.createElement('div'); box.className = 'cw-chart-zoom-rect'; host.append(box)
    drag = { chart, first, x: event.clientX, y: event.clientY, box, pointer: event.pointerId }
    host.setPointerCapture(event.pointerId)
  }
  const move = (event: PointerEvent) => {
    if (!drag || drag.pointer !== event.pointerId) return
    event.preventDefault(); event.stopImmediatePropagation()
    Object.assign(drag.box.style, { left: Math.min(drag.x, event.clientX) + 'px', top: Math.min(drag.y, event.clientY) + 'px',
      width: Math.abs(event.clientX - drag.x) + 'px', height: Math.abs(event.clientY - drag.y) + 'px' })
  }
  const up = (event: PointerEvent) => {
    if (!drag || drag.pointer !== event.pointerId) return
    event.preventDefault(); event.stopImmediatePropagation()
    const { chart, first } = drag, last = drawingDisplay(chart)?.pointAt(event.clientX, event.clientY)
    if (last && last.paneId === first.paneId && Math.abs(event.clientX - drag.x) >= 5 && Math.abs(event.clientY - drag.y) >= 5 && first.time !== last.time) {
      chart.setVisibleRange({ from: Math.min(first.time, last.time), to: Math.max(first.time, last.time) })
      const cell = workspace()?.cells().find(cell => cell.chart === chart)
      if (cell && first.paneId === 'price' && first.price !== last.price) WorkspaceRenderer.forHost(cell.host)?.restorePriceScale({ min: Math.min(first.price, last.price), max: Math.max(first.price, last.price) })
      dirty()
    }
    cancelZoom()
  }
  const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && zoomArmed) { event.preventDefault(); cancelZoom() } }
  const dismiss = (event: PointerEvent) => { if (menu && event.target instanceof Node && !menu.contains(event.target) && !menuOwner?.contains(event.target)) closeMenu() }
  const syncCharts = () => {
    const cells = workspace()?.cells() ?? []
    for (const [chart, off] of charts) if (!cells.some(cell => cell.chart === chart)) { off.forEach(dispose => dispose()); charts.delete(chart) }
    for (const cell of cells) if (!charts.has(cell.chart)) charts.set(cell.chart, [
      cell.chart.on('drawing:tool', ({ type }) => { if (type) cancelZoom() }),
      cell.chart.on('drawing:mode', ({ mode }) => { if (mode) cancelZoom() }),
      cell.chart.on('market:changed', () => { cancelZoom(); closeMenu(); refresh() }),
    ])
  }
  syncCharts()
  const disposers = [workspace()?.on('cell:active', () => {
    const chart = active()
    if (chart !== activeChart) { cancelZoom(); closeMenu(); activeChart = chart }
    refresh()
  }), workspace()?.on('layout:changed', () => { cancelZoom(); closeMenu(); activeChart = active(); refresh() })]
  disposers.push(workspace()?.on('state:changed', refresh))
  disposers.push(workspace()?.on('cell:created', syncCharts), workspace()?.on('cell:destroyed', syncCharts))
  const cancel = (event: PointerEvent) => { if (drag?.pointer === event.pointerId) cancelZoom() }
  const lostCapture = (event: PointerEvent) => { if (event.target === host && drag?.pointer === event.pointerId) cancelZoom() }
  host.addEventListener('pointerdown', outside, true); host.addEventListener('pointermove', move, true)
  host.addEventListener('pointerup', up, true); host.addEventListener('pointercancel', cancel, true)
  host.addEventListener('lostpointercapture', lostCapture, true)
  document.addEventListener('keydown', escape, true); document.addEventListener('pointerdown', dismiss, true)
  return () => {
    observer.disconnect(); cancelZoom(); closeMenu(); added.forEach(node => node.remove()); if (toolbar) delete toolbar.dataset.cwUtilities
    disposers.forEach(dispose => dispose?.()); host.removeEventListener('pointerdown', outside, true); host.removeEventListener('pointermove', move, true)
    charts.forEach(off => off.forEach(dispose => dispose())); charts.clear()
    host.removeEventListener('pointerup', up, true); host.removeEventListener('pointercancel', cancel, true); host.removeEventListener('lostpointercapture', lostCapture, true)
    document.removeEventListener('keydown', escape, true); document.removeEventListener('pointerdown', dismiss, true)
  }
}
