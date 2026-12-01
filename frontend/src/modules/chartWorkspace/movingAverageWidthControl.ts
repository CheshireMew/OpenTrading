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
  trigger.dataset.field = 'width'; trigger.setAttribute('aria-haspopup', 'menu'); trigger.setAttribute('aria-expanded', 'false')
  menu.className = 'cw-ma-width-menu'; menu.id = `cw-ma-width-${crypto.randomUUID()}`; menu.popover = 'auto'
  menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', label); menu.setAttribute('aria-orientation', 'horizontal')
  menu.style.setProperty('--cw-ma-width-count', String(MA_WIDTHS.length))
  trigger.setAttribute('aria-controls', menu.id)
  const options = MA_WIDTHS.map(width => {
    const option = document.createElement('button')
    option.type = 'button'; option.dataset.width = String(width); option.setAttribute('role', 'menuitemradio')
    option.setAttribute('aria-label', cw('maWidthOption', { width })); option.title = cw('maWidthOption', { width })
    option.append(preview(width))
    option.addEventListener('click', () => {
      onChange(width); refresh(); menu.hidePopover(); trigger.focus({ preventScroll: true })
    })
    menu.append(option)
    return option
  })
  const refresh = () => {
    trigger.value = String(line.width)
    const title = `${label} · ${cw('maWidthOption', { width: line.width })}`
    trigger.setAttribute('aria-label', title); trigger.title = title
    const caret = preview(1.5, 'm7 10 5 5 5-5'); caret.classList.add('cw-ma-width-caret')
    trigger.replaceChildren(preview(line.width), caret)
    for (const option of options) {
      const selected = Number(option.dataset.width) === line.width
      option.setAttribute('aria-checked', String(selected)); option.tabIndex = selected ? 0 : -1
    }
  }
  const open = () => {
    if (menu.matches(':popover-open')) return
    menu.showPopover()
    const bounds = trigger.getBoundingClientRect(), width = menu.offsetWidth, height = menu.offsetHeight
    const below = window.innerHeight - bounds.bottom - 8, above = bounds.top - 8
    const top = height > below && above > below ? bounds.top - height - 5 : bounds.bottom + 5
    menu.style.left = Math.max(8, Math.min(bounds.left, window.innerWidth - width - 8)) + 'px'
    menu.style.top = Math.max(8, Math.min(top, window.innerHeight - height - 8)) + 'px'
    trigger.setAttribute('aria-expanded', 'true')
    ;(options.find(option => option.getAttribute('aria-checked') === 'true') ?? options[0])?.focus({ preventScroll: true })
  }
  trigger.addEventListener('click', () => {
    if (menu.matches(':popover-open')) menu.hidePopover()
    else open()
  })
  trigger.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault(); event.stopPropagation(); open()
  })
  menu.addEventListener('toggle', () => trigger.setAttribute('aria-expanded', String(menu.matches(':popover-open'))))
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); menu.hidePopover(); trigger.focus({ preventScroll: true }); return
    }
    const directions: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }
    if (event.key !== 'Home' && event.key !== 'End' && !(event.key in directions)) return
    event.preventDefault(); event.stopPropagation()
    const current = options.findIndex(option => option === document.activeElement)
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : (Math.max(0, current) + directions[event.key]! + options.length) % options.length
    options[index]?.focus({ preventScroll: true })
  })
  menu.addEventListener('focusout', event => {
    if (menu.matches(':popover-open') && event.relatedTarget instanceof Node && !body.contains(event.relatedTarget)) menu.hidePopover()
  })
  refresh(); body.append(trigger, menu)
  return body
}
