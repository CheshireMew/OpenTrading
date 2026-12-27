import type { Drawing, VelaTheme } from '@luxalgo/vela'
import { buildFieldControl } from '@luxalgo/vela/ui'
import IconPlus from '@tabler/icons-vue/icons/IconPlus'
import IconTrash from '@tabler/icons-vue/icons/IconTrash'
import { channelLevelEntries, type ExtendedDrawing } from './drawingExtensions'
import { element, button, iconButton, type DrawingControls } from './drawingSettingsControls'

type Field = ReturnType<Drawing['schema']>['fields'][number]

export function createStylePane(controls: DrawingControls, fields: readonly Field[], theme: VelaTheme, kind: string, renderPane: () => void) {
  const { body, drawing, actions, live, value, consumed, row, checkbox } = controls
  const profile = kind === 'frvp', position = kind === 'position', levels = kind === 'levels'
  const paths = new Set(fields.map(field => field.path))
  const fieldByPath = new Map(fields.map(field => [field.path, field]))
  const color = (path: string, changed?: () => void) => {
    consumed.add(path)
    return buildFieldControl({ kind: 'color', theme, title: fieldByPath.get(path)?.label,
      get: () => String(value(path) ?? theme.textColor), onChange: next => { actions.patch({ [path]: next }); changed?.() } }).el
  }
  const lineControl = (label: string, colorPath: string, widthPath: string, stylePath: string) => {
    for (const path of [colorPath, widthPath, stylePath]) consumed.add(path)
    const control = element('div', 'cw-drawing-line-control')
    const swatch = element('span', 'cw-drawing-line-sample')
    const paint = () => {
      swatch.style.borderTop = `${value(widthPath) ?? 1}px ${value(stylePath) === 'solid' ? 'solid' : value(stylePath) === 'dotted' ? 'dotted' : 'dashed'} ${value(colorPath) ?? theme.textColor}`
    }
    const options = element('div', 'cw-drawing-line-options'); options.popover = 'auto'
    options.setAttribute('role', 'group'); options.setAttribute('aria-label', label)
    const widths = element('div', 'cw-drawing-line-widths')
    for (const width of [1, 2, 3, 4]) {
      const item = button(`${width}px`, () => { actions.patch({ [widthPath]: width }); paint(); options.hidePopover() })
      item.setAttribute('aria-label', `${width}px`); widths.append(item)
    }
    options.append(widths)
    for (const style of ['solid', 'dashed', 'dotted']) options.append(button(style[0]!.toUpperCase() + style.slice(1), () => {
      actions.patch({ [stylePath]: style }); paint(); options.hidePopover()
    }))
    const trigger = button('', () => {
      const rect = trigger.getBoundingClientRect()
      options.style.left = Math.max(8, Math.min(rect.left, innerWidth - 188)) + 'px'
      options.style.top = Math.max(8, Math.min(rect.bottom + 4, innerHeight - 160)) + 'px'
      options.showPopover()
    }, 'cw-drawing-line-trigger')
    trigger.setAttribute('aria-label', `${label} style`); trigger.append(swatch)
    control.append(color(colorPath, paint), trigger, options); paint()
    return control
  }
  const lineStyle = (label: string, colorPath: string, widthPath: string, stylePath: string, enabledPath?: string) => {
    const control = lineControl(label, colorPath, widthPath, stylePath)
    let toggle: HTMLInputElement | undefined
    if (enabledPath) toggle = checkbox(enabledPath, () => { control.inert = !toggle!.checked })
    control.inert = !!enabledPath && !value(enabledPath)
    row(label, control, toggle)
  }
  const channelStyle = () => {
    for (const entry of fields) if (entry.path.startsWith('style.line') || entry.path.startsWith('channelLevels.') || entry.path.startsWith('midline.')) consumed.add(entry.path)
    for (const { path, level, boundary } of channelLevelEntries(live() as ExtendedDrawing)) {
      const line = element('div', 'cw-drawing-channel-level')
      const toggle = boundary ? element('span') : checkbox(`${path}.enabled`, () => { values.inert = value(`${path}.enabled`) !== true })
      const ratio = buildFieldControl({ kind: 'number', value: level.ratio, step: .01, fill: false, commit: 'blur',
        onChange: next => actions.patch({ [`${path}.ratio`]: next }) }).el
      ratio.dataset.drawingSetting = `${path}.ratio`
      const control = lineControl('Level', `${path}.color`, `${path}.width`, `${path}.lineStyle`)
      const values = element('div', 'cw-drawing-channel-values'); values.append(ratio, control); values.inert = !level.enabled
      line.append(toggle, values); body.append(line)
    }
  }
  const field = (entry: Field) => {
    consumed.add(entry.path)
    let control: HTMLElement
    const patch = (next: unknown) => actions.patch({ [entry.path]: next })
    if (entry.kind === 'boolean') {
      control = element('span'); row(entry.label, control, checkbox(entry.path)); return
    } else if (entry.kind === 'color') control = color(entry.path)
    else if (entry.kind === 'select' || entry.kind === 'lineStyle') control = buildFieldControl({ kind: 'select', theme,
      options: entry.options ?? ['solid', 'dashed', 'dotted'].map(name => ({ value: name, label: name[0]!.toUpperCase() + name.slice(1) })),
      value: String(value(entry.path) ?? ''), onChange: patch }).el
    else if (entry.kind === 'text') control = buildFieldControl({ kind: 'textarea', value: String(value(entry.path) ?? ''), rows: 3, onChange: patch }).el
    else control = buildFieldControl({ kind: 'number', value: Number(value(entry.path) ?? 0), min: entry.min, max: entry.max, step: entry.step,
      fill: false, commit: 'blur', onChange: patch }).el
    control.dataset.drawingSetting = entry.path
    row(entry.label, control)
  }
  const levelTable = () => {
    const values = live().editableLevels() ?? []
    const table = element('div', 'cw-drawing-fib-levels')
    values.forEach((level, index) => {
      const line = element('div', 'cw-drawing-fib-level'), path = `levels.${index}`
      const toggle = checkbox(`${path}.enabled`, () => { controls.inert = value(`${path}.enabled`) !== true })
      toggle.setAttribute('aria-label', `Level ${index + 1}`)
      const controls = element('div', 'cw-drawing-fib-fields')
      controls.inert = !level.enabled
      const ratio = buildFieldControl({ kind: 'number', value: level.ratio, step: .001, fill: false, commit: 'blur',
        onChange: next => { if (Number.isFinite(next)) actions.patch({ [`${path}.ratio`]: next }) } }).el
      ratio.dataset.drawingSetting = `${path}.ratio`
      const label = buildFieldControl({ kind: 'text', value: level.label ?? '', placeholder: 'Label…',
        onChange: next => actions.patch({ [`${path}.label`]: next }) }).el
      label.dataset.drawingSetting = `${path}.label`
      controls.append(color(`${path}.color`), ratio, label)
      const remove = iconButton('Remove level', IconTrash, () => {
        const levels = live().editableLevels()
        if (!levels || levels.length <= 1) return
        actions.patch({ levels: levels.filter((_, i) => i !== index).map(level => ({ ...level })) }); renderPane()
      })
      remove.disabled = values.length <= 1
      remove.dataset.drawingLevelRemove = String(index)
      line.append(toggle, controls, remove); table.append(line)
    })
    const add = iconButton('Add level', IconPlus, () => {
      const levels = live().editableLevels()
      if (!levels || levels.length >= 24) return
      actions.patch({ levels: [...levels.map(level => ({ ...level })), { enabled: true, ratio: 1, color: levels[levels.length - 1]?.color ?? theme.textColor }] }); renderPane()
    })
    add.append(document.createTextNode('Add level')); add.classList.add('cw-drawing-add-level'); add.dataset.drawingLevelAdd = ''
    add.disabled = values.length >= 24
    body.append(table, add)
  }

  function style() {
    if (profile) {
      for (const [name, flag, prefix] of [['POC', 'showPoc', 'poc'], ['VAH', 'showVah', 'vah'], ['VAL', 'showVal', 'val'],
        ['Developing POC', 'showDevelopingPoc', 'developingPoc'], ['Developing VA', 'showDevelopingVa', 'developingVa']]) {
        lineStyle(name!, `frvp.${prefix}Color`, 'style.lineWidth', `frvp.${prefix}Style`, `frvp.${flag}`)
      }
      fields.filter(entry => entry.group !== 'behavior' && !consumed.has(entry.path)).forEach(field)
      return
    }
    if (levels) {
      levelTable()
      fields.filter(entry => entry.group !== 'text').forEach(field)
      const options = ['small', 'normal', 'large', 'huge'].map(value => ({ value, label: value[0]!.toUpperCase() + value.slice(1) }))
      if (value('numbersSize') !== undefined) field({ path: 'numbersSize', label: 'Level font size', kind: 'select', options })
      if (value('labelsSize') !== undefined) field({ path: 'labelsSize', label: 'Label font size', kind: 'select', options })
      return
    }
    if (drawing.type === 'box') field(fieldByPath.get('extend')!)
    if (drawing.type === 'parallelchannel') channelStyle()
    else {
      if (paths.has('style.lineColor')) lineStyle(drawing.type === 'box' ? 'Border' : 'Line', 'style.lineColor', 'style.lineWidth', 'style.lineStyle')
      if (paths.has('midline.enabled')) lineStyle('Middle line', 'midline.color', 'midline.width', 'midline.lineStyle', 'midline.enabled')
    }
    if (drawing.type === 'parallelchannel') field(fieldByPath.get('extend')!)
    if (paths.has('style.fillColor')) {
      const input = element('input'); input.type = 'checkbox'; input.checked = !!value('style.fillColor') && value('style.fillColor') !== 'transparent'
      const fill = String(value('style.fillColor') || `${drawing.style.lineColor}26`)
      input.addEventListener('change', () => { actions.patch({ 'style.fillColor': input.checked ? fill : 'transparent' }); control.inert = !input.checked })
      const control = color('style.fillColor'); control.inert = !input.checked; row('Background', control, input)
    }
    fields.filter(entry => entry.group !== 'text' && (!position || entry.group !== 'behavior') && !consumed.has(entry.path)).forEach(field)
  }
  return { field, style }
}
