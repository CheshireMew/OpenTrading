import type { Drawing, SerializedDrawing } from '@luxalgo/vela'
import { h, render, type Component } from 'vue'

export type Actions = {
  resolve: () => Drawing | null
  patch: (values: Record<string, unknown>) => void
  restore: (snapshot: SerializedDrawing) => void
}

const read = (drawing: Drawing, path: string): unknown => path.split('.').reduce<unknown>((value, key) =>
  value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined, drawing)
export const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const node = document.createElement(tag)
  node.className = className; node.textContent = text
  return node
}
export const button = (text: string, action: () => void, className = '') => {
  const node = element('button', className, text)
  node.type = 'button'; node.addEventListener('click', action)
  return node
}
export const iconButton = (label: string, component: Component, action: () => void) => {
  const control = button('', action, 'cw-drawing-row-action'), slot = element('span')
  control.title = label; control.setAttribute('aria-label', label)
  render(h(component, { size: '18', stroke: '1.5', 'aria-hidden': 'true' }), slot)
  control.append(slot.firstElementChild!.cloneNode(true)); render(null, slot)
  return control
}

export function drawingControls(body: HTMLElement, drawing: Drawing, actions: Actions) {
  const live = () => actions.resolve() ?? drawing
  const value = (path: string) => read(live(), path)
  const consumed = new Set<string>()
  const row = (label: string, control: HTMLElement, toggle?: HTMLInputElement) => {
    const line = element('div', 'cw-drawing-field')
    const title = element(toggle ? 'label' : 'span', 'cw-drawing-field-label')
    if (toggle) title.append(toggle)
    title.append(document.createTextNode(label)); line.append(title, control); body.append(line)
    return line
  }
  const checkbox = (path: string, onChange?: () => void) => {
    consumed.add(path)
    const input = element('input'); input.type = 'checkbox'; input.checked = value(path) === true
    input.dataset.drawingSetting = path
    input.addEventListener('change', () => { actions.patch({ [path]: input.checked }); onChange?.() })
    return input
  }
  return { body, drawing, actions, live, value, consumed, row, checkbox }
}

export type DrawingControls = ReturnType<typeof drawingControls>
