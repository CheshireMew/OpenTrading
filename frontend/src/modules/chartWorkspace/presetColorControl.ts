import { PRESET_COLORS, buildPresetColorGrid } from './presetColors.mjs'
import './presetColorControl.css'

export function presetColorControl(value: () => string, label: () => string, onChange: (color: string) => void) {
  const el = document.createElement('div'), trigger = document.createElement('button'), menu = document.createElement('div')
  el.className = 'cw-color-control'; trigger.type = 'button'; trigger.className = 'cw-color-trigger'
  trigger.setAttribute('aria-haspopup', 'menu'); trigger.setAttribute('aria-expanded', 'false')
  menu.className = 'cw-color-menu'; menu.id = `cw-color-${crypto.randomUUID()}`; menu.popover = 'auto'
  trigger.setAttribute('aria-controls', menu.id)
  const grid = buildPresetColorGrid(PRESET_COLORS, value(), color => {
    onChange(color); refresh(); close(); trigger.focus({ preventScroll: true })
  }, label())
  menu.append(grid.el)
  const refresh = () => {
    trigger.value = value(); trigger.style.setProperty('--cw-swatch-color', value())
    trigger.setAttribute('aria-label', `${label()} · ${value()}`); trigger.title = `${label()} · ${value()}`
    grid.el.setAttribute('aria-label', label()); grid.setValue(value())
  }
  const close = () => { if (menu.matches(':popover-open')) menu.hidePopover() }
  const open = () => {
    if (menu.matches(':popover-open')) return
    menu.showPopover()
    const bounds = trigger.getBoundingClientRect(), width = menu.offsetWidth, height = menu.offsetHeight
    const below = window.innerHeight - bounds.bottom - 8, above = bounds.top - 8
    const top = height > below && above > below ? bounds.top - height - 5 : bounds.bottom + 5
    menu.style.left = Math.max(8, Math.min(bounds.left, window.innerWidth - width - 8)) + 'px'
    menu.style.top = Math.max(8, Math.min(top, window.innerHeight - height - 8)) + 'px'
    trigger.setAttribute('aria-expanded', 'true'); grid.focusSelected()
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
  trigger.append(document.createElement('span'))
  refresh(); el.append(trigger, menu)
  return { el, trigger, refresh, close }
}
