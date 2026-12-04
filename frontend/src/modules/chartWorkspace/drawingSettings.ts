import { deserializeDrawing, getDrawingType, type Drawing, type DrawingPoint, type OHLCV, type SerializedDrawing, type VelaTheme } from '@luxalgo/vela'
import { applyThemeTokens, buildFieldControl, closeColorPopover, closeOpenPopovers, Dialog, fieldGrid } from '@luxalgo/vela/ui'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { h, render, type Component } from 'vue'
import IconX from '@tabler/icons-vue/icons/IconX'
import IconPlus from '@tabler/icons-vue/icons/IconPlus'
import IconTrash from '@tabler/icons-vue/icons/IconTrash'
import IconTemplate from '@tabler/icons-vue/icons/IconTemplate'
import { WorkspaceRenderer } from './chartPresentation'
import { channelLevelEntries, type ExtendedDrawing } from './drawingExtensions'
import { drawingIntervalGroups, drawingVisibility } from './drawingVisibility'
import { applyDrawingTemplate, drawingTemplates, removeDrawingTemplate, saveDrawingTemplate } from './drawingTemplates'
import { drawingDisplay } from './drawingDisplay'
import {isPriceChart,type PriceTimeline} from './priceChartTypes'
import './nativeChart.css'

type Field = ReturnType<Drawing['schema']>['fields'][number]
type Actions = {
  resolve: () => Drawing | null
  patch: (values: Record<string, unknown>) => void
  restore: (snapshot: SerializedDrawing) => void
}
type Detail = { drawing: Drawing; actions: Actions; kind: string; theme: VelaTheme; ui: Dialog | null; onClose?: () => void; renderInputs?: (host: HTMLElement, actions: Actions) => void }

const read = (drawing: Drawing, path: string): unknown => path.split('.').reduce<unknown>((value, key) =>
  value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined, drawing)
const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const node = document.createElement(tag)
  node.className = className; node.textContent = text
  return node
}
const button = (text: string, action: () => void, className = '') => {
  const node = element('button', className, text)
  node.type = 'button'; node.addEventListener('click', action)
  return node
}
const iconButton = (label: string, component: Component, action: () => void) => {
  const control = button('', action, 'cw-drawing-row-action'), slot = element('span')
  control.title = label; control.setAttribute('aria-label', label)
  render(h(component, { size: '18', stroke: '1.5', 'aria-hidden': 'true' }), slot)
  control.append(slot.firstElementChild!.cloneNode(true)); render(null, slot)
  return control
}

export function installDrawingSettings(host: HTMLElement, workspace: () => VelaWorkspace | undefined) {
  const dialogs = new Set<Dialog>()
  const settings = (event: Event) => {
    const detail = (event as CustomEvent<Detail>).detail
    if (!['drawing', 'frvp', 'position', 'levels'].includes(detail.kind)) return
    if (detail.kind === 'position' && !detail.renderInputs) return
    const owner = workspace()?.cells().find(cell => event.target instanceof Node && cell.host.contains(event.target))
    if (!owner) return
    event.preventDefault()
    const { drawing, theme } = detail
    let accepted = false, destroyed = false, ui: Dialog | undefined
    const actions: Actions = { ...detail.actions, patch: values => { if (!destroyed) detail.actions.patch(values) } }
    // Renderer instances include global and timeframe visibility overrides.
    // Cancel restores the stored object, including its individual flags.
    const snapshot = structuredClone(owner.chart.drawings.all().find(item => item.id === drawing.id) ?? drawing.serialize())
    const history = drawingDisplay(owner.chart)
    const live = () => actions.resolve() ?? drawing
    const value = (path: string) => read(live(), path)
    const fields = drawing.schema().fields
    const paths = new Set(fields.map(field => field.path))
    const fieldByPath = new Map(fields.map(field => [field.path, field]))
    const consumed = new Set<string>()
    const close = (commit = false) => { accepted = commit; ui?.destroy() }
    ui = new Dialog({
      host: event.target as HTMLElement,
      title: getDrawingType(drawing.type)?.label ?? drawing.type,
      modal: false, contained: true, align: 'center', draggable: true, flush: true,
      initialFocusEl: () => ui?.panel ?? null,
      closeOnEscape: false, className: 'vela-dialog--form vela-dialog--drawing cw-drawing-settings',
      footer(footer) {
        const templates = element('details', 'cw-drawing-template')
        const summary = element('summary', '', 'Template'), chevron = element('span')
        render(h(IconTemplate, { size: '16', stroke: '1.5', 'aria-hidden': 'true' }), chevron)
        summary.append(chevron.firstElementChild!.cloneNode(true)); render(null, chevron)
        const menu = element('div', 'cw-drawing-template-menu')
        menu.popover = 'auto'
        const closeTemplates = () => { menu.hidePopover(); templates.open = false }
        const positionMenu = () => {
          const rect = summary.getBoundingClientRect()
          menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px'
          menu.style.top = Math.max(8, rect.top - menu.offsetHeight - 4) + 'px'
        }
        menu.addEventListener('toggle', event => { if ((event as ToggleEvent).newState === 'closed') templates.open = false })
        templates.append(summary, menu)
        const reset = () => {
          const defaults = getDrawingType(drawing.type)
          if (!defaults) return
          const current = owner.chart.drawings.all().find(item => item.id === drawing.id)
          if (!current) return
          const fresh = defaults.create({ type: drawing.type, paneId: drawing.paneId, anchors: current.anchors, style: defaults.defaultStyle }).serialize()
          const text = current.text ? { ...(fresh.text ?? { size: 'normal' as const, hAlign: 'center' as const, vAlign: 'center' as const }), value: current.text.value } : fresh.text
          actions.restore({ ...current, style: fresh.style, props: fresh.props, text })
          closeTemplates(); renderPane()
        }
        const populate = (editing = false) => {
          menu.replaceChildren()
          const error = (text: string) => { const message = element('div', 'cw-drawing-template-error', text); message.setAttribute('role', 'alert'); menu.append(message) }
          if (editing) {
            const name = element('input'); name.type = 'text'; name.required = true; name.maxLength = 80
            name.placeholder = 'Template name'; name.setAttribute('aria-label', 'Template name'); name.dataset.drawingTemplateName = ''
            const save = () => {
              if (!name.value.trim() || !name.reportValidity()) return
              const current = owner.chart.drawings.all().find(item => item.id === drawing.id)
              if (!current) return
              try { saveDrawingTemplate(name.value, current); populate(); closeTemplates() }
              catch { error('Could not save template') }
            }
            name.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); save() } })
            const controls = element('div', 'cw-drawing-template-actions')
            controls.append(button('Cancel', () => populate()), button('Save', save))
            menu.append(name, controls); positionMenu(); queueMicrotask(() => name.focus())
            return
          }
          menu.append(button('Reset settings', reset))
          for (const template of drawingTemplates(drawing.type)) {
            const line = element('div', 'cw-drawing-template-item'), label = element('span', '', template.name)
            label.dataset.cwUserText = ''
            const apply = button('', () => {
              const current = owner.chart.drawings.all().find(item => item.id === drawing.id)
              if (!current) return
              actions.restore(applyDrawingTemplate(template, current)); closeTemplates(); renderPane()
            })
            apply.title = 'Apply template'; apply.dataset.drawingTemplateApply = template.id; apply.append(label)
            const remove = iconButton('Remove template', IconTrash, () => {
              try { removeDrawingTemplate(template.id); populate() } catch { error('Could not remove template') }
            })
            remove.dataset.drawingTemplateRemove = template.id; line.append(apply, remove); menu.append(line)
          }
          const saveAs = button('Save as…', () => populate(true)); saveAs.dataset.drawingTemplateSave = ''; menu.append(saveAs)
          positionMenu()
        }
        populate(); templates.addEventListener('toggle', () => {
          if (destroyed) return
          if (templates.open) { populate(); menu.showPopover(); positionMenu() }
          else menu.hidePopover()
        })
        footer.append(templates, button('Cancel', () => close(), 'cw-drawing-cancel'), button('Ok', () => close(true), 'cw-drawing-confirm'))
      },
      onOpenChange(open) { if (!open) close() },
    })
    const panel = ui
    applyThemeTokens(panel.panel, theme)
    const closeButton = panel.panel.querySelector<HTMLButtonElement>('.vela-dialog-close')
    if (closeButton) {
      closeButton.setAttribute('aria-label', 'Close')
      const icon = element('span')
      render(h(IconX, { size: '24', stroke: '1.25', 'aria-hidden': 'true' }), icon)
      closeButton.replaceChildren(icon.firstElementChild!.cloneNode(true))
      render(null, icon)
    }
    const destroy = panel.destroy.bind(panel)
    panel.destroy = () => {
      if (destroyed) return
      destroyed = true
      closeColorPopover(); closeOpenPopovers()
      detail.onClose?.()
      const current = owner.chart.drawings.all().find(item => item.id === drawing.id)
      if (!accepted && current && current.createdAt === snapshot.createdAt && current.type === snapshot.type) actions.restore(snapshot)
      history?.settingsEdit?.(drawing.id, 'end', accepted)
      dialogs.delete(panel); destroy()
    }
    dialogs.add(panel); detail.ui = panel

    const tabs = element('div', 'cw-drawing-tabs')
    tabs.setAttribute('role', 'tablist')
    const body = element('div', 'cw-drawing-pane')
    body.setAttribute('role', 'tabpanel')
    const profile = detail.kind === 'frvp'
    const position = detail.kind === 'position', levels = detail.kind === 'levels'
    let active = profile || position ? 'Inputs' : 'Style'
    const names = [...(profile || position ? ['Inputs'] : []), 'Style', ...(fields.some(field => field.group === 'text') ? ['Text'] : []), 'Coordinates', 'Visibility']
    const tabButtons = names.map(name => {
      const tab = button(name, () => { active = name; renderPane() })
      tab.setAttribute('role', 'tab'); tabs.append(tab)
      return tab
    })
    tabs.addEventListener('keydown', e => {
      const index = names.indexOf(active)
      const next = e.key === 'ArrowRight' ? (index + 1) % names.length : e.key === 'ArrowLeft' ? (index + names.length - 1) % names.length : -1
      if (next < 0) return
      e.preventDefault(); active = names[next]!; renderPane(); tabButtons[next]?.focus()
    })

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
    const bars: readonly OHLCV[] = [...(WorkspaceRenderer.forHost(owner.host)?.drawingBars ?? [])]
    const timeline=isPriceChart(owner.chart.renderer.get('priceStyle'))?owner.chart.renderer.get('opentrading.priceTimeline') as PriceTimeline|undefined:undefined
    const barStep = bars.length > 1 ? Math.max(1,bars[bars.length - 1]!.time - bars[bars.length - 2]!.time) : 60_000
    const barIndex = (point: DrawingPoint) => {
      if (!bars.length) return 0
      if(timeline)return Math.round(timeline.pointLogical(point))-bars.length+1
      const time=point.time
      let lo = 0, hi = bars.length
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (bars[mid]!.time < time) lo = mid + 1; else hi = mid }
      if (lo === bars.length) return Math.round((time - bars[bars.length - 1]!.time) / barStep)
      if (lo === 0) return Math.round((time - bars[0]!.time) / barStep) - bars.length + 1
      return (Math.abs(bars[lo]!.time - time) < Math.abs(bars[lo - 1]!.time - time) ? lo : lo - 1) - bars.length + 1
    }
    const timeAtBar = (index: number) => {
      const absolute = index + bars.length - 1
      return bars[absolute]?.time ?? (absolute < 0 ? bars[0]!.time + absolute * barStep : bars[bars.length - 1]!.time + index * barStep)
    }
    const coordinates = () => {
      const slots = live().anchorSchema().slots
      live().anchors.forEach((anchor, index) => {
        if (drawing.type === 'parallelchannel' && index > 1) return
        const update = (next: Partial<DrawingPoint>) => {
          const copy = deserializeDrawing(live().serialize())
          if (!copy) return
          const offset = copy.type === 'parallelchannel' && copy.anchors[2]
            ? copy.anchors[2].price - (copy.anchors[0]!.price + copy.anchors[1]!.price) / 2 : null
          copy.anchors[index] = { ...copy.anchors[index]!, ...next }; copy.constrainHandleDrag(index)
          if (offset !== null) copy.anchors[2] = { time: (copy.anchors[0]!.time + copy.anchors[1]!.time) / 2,barBlend:[{...copy.anchors[0]!},{...copy.anchors[1]!},.5],
            price: (copy.anchors[0]!.price + copy.anchors[1]!.price) / 2 + offset }
          actions.patch({ anchors: copy.anchors })
        }
        const values = element('div', 'cw-drawing-coordinate-values')
        if (slots[index]?.free !== 'x') {
          const price = buildFieldControl({ kind: 'number', title: 'Price', value: anchor.price, commit: 'blur', fill: false, onChange: price => update({ price }) }).el
          price.dataset.drawingCoordinate = `${index}.price`; values.append(price)
        }
        if (bars.length && slots[index]?.free !== 'y') {
          const bar = buildFieldControl({ kind: 'number', title: 'Bar', value: barIndex(anchor), integer: true, commit: 'blur', fill: false,
            onChange: index => update(timeline?timeline.pointAt(index+bars.length-1,anchor.price):{ time: timeAtBar(index) }) }).el
          bar.dataset.drawingCoordinate = `${index}.bar`; values.append(bar)
        }
        const caption = slots[index]?.free === 'x' ? '(bar)' : slots[index]?.free === 'y' ? '(price)' : '(price, bar)'
        row(`#${index + 1}`, values).firstElementChild!.append(element('span', '', caption))
      })
      if (drawing.type === 'parallelchannel' && live().anchors.length >= 3) {
        const [a, b, c] = live().anchors
        const offset = buildFieldControl({ kind: 'number', value: c!.price - (a!.price + b!.price) / 2, commit: 'blur', fill: false,
          onChange: offset => {
            const anchors = live().anchors.map(anchor => ({ ...anchor }))
            anchors[2]!.price = (anchors[0]!.price + anchors[1]!.price) / 2 + offset
            actions.patch({ anchors })
          } }).el
        offset.dataset.drawingCoordinate = 'offset'
        row('Price offset', offset)
      }
    }
    const visibility = () => {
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
    function renderPane() {
      closeColorPopover(); closeOpenPopovers()
      body.replaceChildren(); body.classList.remove('cw-drawing-visibility'); consumed.clear()
      panel.panel.style.width = `min(${position || levels ? 560 : active === 'Visibility' ? 460 : 380}px,calc(100% - 24px))`
      tabButtons.forEach((tab, index) => { tab.setAttribute('aria-selected', String(names[index] === active)); tab.tabIndex = names[index] === active ? 0 : -1 })
      if (active === 'Coordinates') { coordinates(); return }
      if (active === 'Visibility') { visibility(); return }
      if (active === 'Inputs') {
        if (position) { const grid = fieldGrid({ variant: 'inputs' }); grid.classList.add('cw-drawing-native-inputs'); detail.renderInputs!(grid, actions); body.append(grid) }
        else fields.filter(entry => entry.group === 'behavior').forEach(field)
        return
      }
      if (active === 'Text') { fields.filter(entry => entry.group === 'text').forEach(field); return }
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
    panel.body.append(tabs, body); renderPane()
    history?.settingsEdit?.(drawing.id, 'begin')
    panel.panel.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return
      // The non-modal dialog's layer prevents Escape's browser default before
      // bubbling. Its native popovers consume propagation themselves; events
      // reaching this panel still belong to this settings transaction.
      e.preventDefault(); e.stopPropagation()
      const popover = panel.panel.querySelector<HTMLElement>('[popover]:popover-open')
      if (popover) popover.hidePopover()
      else close()
    })
    panel.show()
  }
  host.addEventListener('opentrading:drawing-settings', settings)
  return () => { host.removeEventListener('opentrading:drawing-settings', settings); for (const dialog of [...dialogs]) dialog.destroy() }
}
