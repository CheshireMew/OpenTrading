export function bindControlPopover(el: HTMLElement, trigger: HTMLButtonElement, menu: HTMLElement, focusSelected: () => void) {
  trigger.setAttribute('aria-haspopup', 'menu')
  trigger.setAttribute('aria-expanded', 'false')
  trigger.setAttribute('aria-controls', menu.id)
  menu.popover = 'auto'
  const close = () => { if (menu.matches(':popover-open')) menu.hidePopover() }
  const open = () => {
    if (menu.matches(':popover-open')) return
    menu.showPopover()
    const bounds = trigger.getBoundingClientRect(), width = menu.offsetWidth, height = menu.offsetHeight
    const below = window.innerHeight - bounds.bottom - 8, above = bounds.top - 8
    const top = height > below && above > below ? bounds.top - height - 5 : bounds.bottom + 5
    menu.style.left = Math.max(8, Math.min(bounds.left, window.innerWidth - width - 8)) + 'px'
    menu.style.top = Math.max(8, Math.min(top, window.innerHeight - height - 8)) + 'px'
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
