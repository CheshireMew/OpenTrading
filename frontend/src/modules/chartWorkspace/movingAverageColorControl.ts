import type { MovingAverageLine } from './movingAverages'
import { presetColorControl } from './presetColorControl'

export function movingAverageColorControl(line: MovingAverageLine, label: string, onChange: (color: string) => void) {
  const control = presetColorControl(() => line.color, () => label, onChange)
  control.el.classList.add('cw-ma-color'); control.trigger.dataset.field = 'color'
  return control.el
}
