export function placeControlPopover(panel: HTMLElement, trigger: DOMRectReadOnly) {
  const width = panel.offsetWidth, height = panel.offsetHeight
  const below = window.innerHeight - trigger.bottom - 8, above = trigger.top - 8
  const top = height > below && above > below ? trigger.top - height - 5 : trigger.bottom + 5
  panel.style.left = Math.max(8, Math.min(trigger.left, window.innerWidth - width - 8)) + 'px'
  panel.style.top = Math.max(8, Math.min(top, window.innerHeight - height - 8)) + 'px'
}

export function bindControlPopover(el: HTMLElement, trigger: HTMLButtonElement, menu: HTMLElement, focusSelected: () => void) {
  trigger.setAttribute('aria-haspopup', 'menu')
  trigger.setAttribute('aria-expanded', 'false')
  trigger.setAttribute('aria-controls', menu.id)
  menu.popover = 'auto'
  const close = () => { if (menu.matches(':popover-open')) menu.hidePopover() }
  const open = () => {
    if (menu.matches(':popover-open')) return
    menu.showPopover()
    placeControlPopover(menu, trigger.getBoundingClientRect())
    trigger.setAttribute('aria-expanded', 'true'); focusSelected()
  }
  trigger.addEventListener('click', () => { if (menu.matches(':popover-open')) close(); else open() })
  trigger.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault(); event.stopPropagation(); open()
  })
  menu.addEventListener('toggle', () => trigger.setAttribute('aria-expanded', String(menu.matches(':popover-open'))))
  menu.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    event.preventDefault(); event.stopPropagation(); close(); trigger.focus({ preventScroll: true })
  })
  menu.addEventListener('focusout', event => {
    if (event.relatedTarget instanceof Node && !el.contains(event.relatedTarget)) close()
  })
  return close
}
