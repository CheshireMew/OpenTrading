import { drawingIntervalGroups, drawingVisibility } from './drawingVisibility'
import { element, type DrawingControls } from './drawingSettingsControls'

export function renderVisibilityPane(controls: DrawingControls) {
  const { body, checkbox, actions, value } = controls
  body.classList.add('cw-drawing-visibility')
  const boolean = (label: string, path: string) => {
    const line = element('label', 'cw-drawing-visibility-label')
    line.append(checkbox(path), document.createTextNode(label)); body.append(line)
  }
  boolean('Ticks', 'visibility.ticks')
  for (const { key, label, max } of drawingIntervalGroups) {
    const line = element('div', 'cw-drawing-visibility-row'), title = element('label', 'cw-drawing-visibility-label')
    const toggle = checkbox(`visibility.${key}.enabled`, () => { controls.inert = !toggle.checked })
    title.append(toggle, document.createTextNode(label))
    const controls = element('div', 'cw-drawing-visibility-controls')
    controls.inert = !toggle.checked
    const from = element('input'), to = element('input'), slider = element('div', 'cw-drawing-visibility-slider')
    const low = element('input'), high = element('input'), track = element('span', 'cw-drawing-visibility-track')
    for (const input of [from, to, low, high]) { input.min = '1'; input.max = String(max); input.step = '1' }
    from.type = to.type = 'number'; low.type = high.type = 'range'
    for (const [input, edge] of [[from, 'from'], [to, 'to'], [low, 'from'], [high, 'to']] as const) {
      input.dataset.drawingVisibility = `${key}.${edge}`
      input.setAttribute('aria-label', `${label} ${edge === 'from' ? 'minimum' : 'maximum'}`)
      input.addEventListener(input.type === 'range' ? 'input' : 'change', () => {
        const rule = drawingVisibility(value('visibility')), next = input.valueAsNumber
        if (!Number.isFinite(next)) { sync(); return }
        const n = Math.max(1, Math.min(max, Math.round(next)))
        rule[key][edge] = n
        if (edge === 'from' && n > rule[key].to) rule[key].to = n
        if (edge === 'to' && n < rule[key].from) rule[key].from = n
        actions.patch({ visibility: rule }); sync()
      })
    }
    const sync = () => {
      const range = drawingVisibility(value('visibility'))[key]
      from.value = low.value = String(range.from); to.value = high.value = String(range.to)
      slider.style.setProperty('--cw-range-from', `${(range.from - 1) / (max - 1) * 100}%`)
      slider.style.setProperty('--cw-range-to', `${(range.to - 1) / (max - 1) * 100}%`)
    }
    slider.append(track, low, high); controls.append(from, slider, to); line.append(title, controls); body.append(line); sync()
  }
  boolean('Ranges', 'visibility.ranges')
}
