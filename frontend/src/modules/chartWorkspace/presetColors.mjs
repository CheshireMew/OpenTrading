export const PRESET_COLORS = Object.freeze([
  '#3786ff', '#f5a623', '#9b6dff', '#089981', '#e85d75', '#26c6da',
  '#ff0000', '#fdd835', '#43a047', '#ffffff', '#787b86', '#212121',
])

// Self-contained so the Vela patch can use the same grid as the app controls.
export function buildPresetColorGrid(presets, color, onChange, label = 'Color') {
  const doc = document
  if (!doc.getElementById('cw-preset-colors-style')) {
    const style = doc.createElement('style')
    style.id = 'cw-preset-colors-style'
    style.textContent = `
.cw-preset-colors{display:grid;grid-template-columns:repeat(6,32px);gap:4px;width:max-content;color:var(--vela-fg,var(--ui-text));}
.cw-preset-colors>.cw-preset-color{display:grid;place-items:center;box-sizing:border-box;width:32px;height:32px;min-height:32px;padding:4px;border:1px solid transparent;border-radius:4px;background:transparent;cursor:pointer;}
.cw-preset-color>span{display:block;width:100%;height:100%;border-radius:2px;box-shadow:inset 0 0 0 1px #80808059;pointer-events:none;}
.cw-preset-colors>.cw-preset-color[aria-checked=true]{border-color:var(--vela-fg,var(--ui-text));background:var(--vela-hover,var(--ui-hover));}
.cw-preset-colors>.cw-preset-color:hover{background:var(--vela-hover-strong,var(--ui-hover));}
.cw-preset-colors>.cw-preset-color:focus-visible{outline:2px solid var(--vela-focus,var(--ui-blue));outline-offset:1px;}
`
    doc.head.append(style)
  }
  const el = doc.createElement('div'), options = []
  el.className = 'cw-preset-colors'; el.setAttribute('role', 'menu'); el.setAttribute('aria-label', label)
  const add = value => {
    const option = doc.createElement('button'), swatch = doc.createElement('span')
    option.type = 'button'; option.className = 'cw-preset-color'; option.dataset.color = value
    option.setAttribute('role', 'menuitemradio'); option.setAttribute('aria-label', `${label} · ${value}`); option.title = value
    swatch.style.background = value; option.append(swatch)
    option.addEventListener('click', event => {
      event.stopPropagation(); setValue(value); onChange(value)
    })
    el.append(option); options.push(option)
  }
  for (const value of new Set(presets.map(value => value.toLowerCase()))) add(value)
  function setValue(value) {
    const current = value.toLowerCase()
    // Preserve saved colors without exposing a custom color editor.
    if (!options.some(option => option.dataset.color === current)) add(current)
    for (const option of options) {
      const selected = option.dataset.color === current
      option.setAttribute('aria-checked', String(selected)); option.tabIndex = selected ? 0 : -1
    }
  }
  el.addEventListener('keydown', event => {
    const directions = { ArrowRight: 1, ArrowDown: 6, ArrowLeft: -1, ArrowUp: -6 }
    if (event.key !== 'Home' && event.key !== 'End' && !(event.key in directions)) return
    event.preventDefault(); event.stopPropagation()
    const current = options.indexOf(doc.activeElement)
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : (Math.max(0, current) + directions[event.key] + options.length) % options.length
    options[index]?.focus({ preventScroll: true })
  })
  setValue(color)
  return { el, setValue, focusSelected() { options.find(option => option.getAttribute('aria-checked') === 'true')?.focus({ preventScroll: true }) } }
}
