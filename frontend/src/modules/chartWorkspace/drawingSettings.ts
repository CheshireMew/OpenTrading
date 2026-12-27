import { getDrawingType, type Drawing, type VelaTheme } from '@luxalgo/vela'
import { applyThemeTokens, closeColorPopover, closeOpenPopovers, Dialog, fieldGrid } from '@luxalgo/vela/ui'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { h, render } from 'vue'
import IconX from '@tabler/icons-vue/icons/IconX'
import { cw } from '@/i18n/workspace'
import { drawingDisplay } from './drawingDisplay'
import { element, button, drawingControls, type Actions } from './drawingSettingsControls'
import { renderDrawingFooter } from './drawingTemplateMenu'
import { createStylePane } from './drawingStylePane'
import { createCoordinatesPane } from './drawingCoordinatesPane'
import { renderVisibilityPane } from './drawingVisibilityPane'
import './nativeChart.css'

type Detail = { drawing: Drawing; actions: Actions; kind: string; theme: VelaTheme; ui: Dialog | null; onClose?: () => void; renderInputs?: (host: HTMLElement, actions: Actions) => void }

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
    const currentDrawing = () => owner.chart.drawings.all().find(item => item.id === drawing.id)
    const snapshot = structuredClone(currentDrawing() ?? drawing.serialize())
    const history = drawingDisplay(owner.chart)
    const fields = drawing.schema().fields
    const close = (commit = false) => { accepted = commit; ui?.destroy() }
    ui = new Dialog({
      host: event.target as HTMLElement,
      title: getDrawingType(drawing.type)?.label ?? drawing.type,
      modal: false, contained: true, align: 'center', draggable: true, flush: true,
      initialFocusEl: () => ui?.panel ?? null,
      closeOnEscape: false, className: 'vela-dialog--form vela-dialog--drawing cw-drawing-settings',
      footer: footer => renderDrawingFooter(footer, { drawing, currentDrawing, actions, isDestroyed: () => destroyed, renderPane, close }),
      onOpenChange(open) { if (!open) close() },
    })
    const panel = ui
    applyThemeTokens(panel.panel, theme)
    const closeButton = panel.panel.querySelector<HTMLButtonElement>('.vela-dialog-close')
    if (closeButton) {
      closeButton.setAttribute('aria-label', cw('close'))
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
      const current = currentDrawing()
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

    const controls = drawingControls(body, drawing, actions)
    const { field, style } = createStylePane(controls, fields, theme, detail.kind, renderPane)
    const coordinates = createCoordinatesPane(owner, controls)
    function renderPane() {
      closeColorPopover(); closeOpenPopovers()
      body.replaceChildren(); body.classList.remove('cw-drawing-visibility'); controls.consumed.clear()
      panel.panel.style.width = `min(${position || levels ? 560 : active === 'Visibility' ? 460 : 380}px,calc(100% - 24px))`
      tabButtons.forEach((tab, index) => { tab.setAttribute('aria-selected', String(names[index] === active)); tab.tabIndex = names[index] === active ? 0 : -1 })
      if (active === 'Coordinates') { coordinates(); return }
      if (active === 'Visibility') { renderVisibilityPane(controls); return }
      if (active === 'Inputs') {
        if (position) { const grid = fieldGrid({ variant: 'inputs' }); grid.classList.add('cw-drawing-native-inputs'); detail.renderInputs!(grid, actions); body.append(grid) }
        else fields.filter(entry => entry.group === 'behavior').forEach(field)
        return
      }
      if (active === 'Text') { fields.filter(entry => entry.group === 'text').forEach(field); return }
      style()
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
