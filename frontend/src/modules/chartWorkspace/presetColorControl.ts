import { bindControlPopover } from './controlPopover'
import { PRESET_COLORS, buildPresetColorGrid } from './presetColors.mjs'
import './presetColorControl.css'

export function presetColorControl(value: () => string, label: () => string, onChange: (color: string) => void) {
  const el = document.createElement('div'), trigger = document.createElement('button'), menu = document.createElement('div')
  el.className = 'cw-color-control'; trigger.type = 'button'; trigger.className = 'cw-color-trigger'
  menu.className = 'cw-color-menu'; menu.id = `cw-color-${crypto.randomUUID()}`
  const grid = buildPresetColorGrid(PRESET_COLORS, value(), color => {
    onChange(color); refresh(); close(); trigger.focus({ preventScroll: true })
  }, label())
  menu.append(grid.el)
  const refresh = () => {
    trigger.value = value(); trigger.style.setProperty('--cw-swatch-color', value())
    trigger.setAttribute('aria-label', `${label()} · ${value()}`); trigger.title = `${label()} · ${value()}`
    grid.el.setAttribute('aria-label', label()); grid.setValue(value())
  }
  const close = bindControlPopover(el, trigger, menu, () => grid.focusSelected())
  trigger.append(document.createElement('span'))
  refresh(); el.append(trigger, menu)
  return { el, trigger, refresh, close }
}
