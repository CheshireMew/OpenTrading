import './nativeChart.css'

export function installChartStyleMenu(trigger: HTMLButtonElement | null | undefined) {
  const menu = trigger?.ownerDocument.getElementById(trigger.getAttribute('aria-controls') ?? '')
  const layer = menu?.parentElement
  if (!trigger || !menu || !layer) return
  // Keep theme and locale inheritance while escaping a chart card's clipping.
  layer.popover = 'manual'
  layer.classList.add('cw-chart-style-menu')
  const project = () => {
    const open = menu.dataset.state === 'open'
    if (open && !layer.matches(':popover-open')) {
      layer.showPopover()
      // A reused list retains its old scroll offset, even across viewport sizes.
      menu.scrollTop = 0
    } else if (!open && layer.matches(':popover-open')) layer.hidePopover()
  }
  const observer = new MutationObserver(project)
  observer.observe(menu, { attributes: true, attributeFilter: ['data-state'] })
  const close = () => { if (menu.dataset.state === 'open') trigger.click() }
  project()
  return {
    close,
    dispose() {
      close(); observer.disconnect()
      if (layer.matches(':popover-open')) layer.hidePopover()
    },
  }
}
