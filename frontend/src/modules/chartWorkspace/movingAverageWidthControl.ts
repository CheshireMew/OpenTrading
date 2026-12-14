import { bindControlPopover } from './controlPopover'
import { cw } from './locale'
import { MA_WIDTHS, type MovingAverageLine } from './movingAverages'

function preview(width: number, path = 'M3 17 8 10 13 15 21 5') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const line = document.createElementNS(svg.namespaceURI, 'path')
  line.setAttribute('d', path); line.setAttribute('fill', 'none'); line.setAttribute('stroke', 'currentColor')
  line.setAttribute('stroke-width', String(width)); line.setAttribute('stroke-linecap', 'round'); line.setAttribute('stroke-linejoin', 'round')
  svg.append(line)
  return svg
}

export function movingAverageWidthControl(line: MovingAverageLine, label: string, onChange: (width: number) => void) {
  const body = document.createElement('div'), trigger = document.createElement('button'), menu = document.createElement('div')
  body.className = 'cw-ma-width'; trigger.type = 'button'; trigger.className = 'cw-ma-width-trigger'
  trigger.dataset.field = 'width'
  menu.className = 'cw-ma-width-menu'; menu.id = `cw-ma-width-${crypto.randomUUID()}`
  menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', label); menu.setAttribute('aria-orientation', 'horizontal')
  menu.style.setProperty('--cw-ma-width-count', String(MA_WIDTHS.length))
  const options = MA_WIDTHS.map(width => {
    const option = document.createElement('button')
    option.type = 'button'; option.dataset.width = String(width); option.setAttribute('role', 'menuitemradio')
    option.setAttribute('aria-label', cw('maWidthOption', { width })); option.title = cw('maWidthOption', { width })
    option.append(preview(width))
    option.addEventListener('click', () => {
      onChange(width); refresh(); close(); trigger.focus({ preventScroll: true })
    })
    menu.append(option)
    return option
  })
  const refresh = () => {
    trigger.value = String(line.width)
    const title = `${label} · ${cw('maWidthOption', { width: line.width })}`
    trigger.setAttribute('aria-label', title); trigger.title = title
    trigger.replaceChildren(preview(line.width))
    for (const option of options) {
      const selected = Number(option.dataset.width) === line.width
      option.setAttribute('aria-checked', String(selected)); option.tabIndex = selected ? 0 : -1
    }
  }
  const close = bindControlPopover(body, trigger, menu, () => {
    const selected = options.find(option => option.getAttribute('aria-checked') === 'true')
    ;(selected ?? options[0])?.focus({ preventScroll: true })
  })
  menu.addEventListener('keydown', event => {
    const directions: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }
    if (event.key !== 'Home' && event.key !== 'End' && !(event.key in directions)) return
    event.preventDefault(); event.stopPropagation()
    const current = options.findIndex(option => option === document.activeElement)
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : (Math.max(0, current) + directions[event.key]! + options.length) % options.length
    options[index]?.focus({ preventScroll: true })
  })
  refresh(); body.append(trigger, menu)
  return body
}
