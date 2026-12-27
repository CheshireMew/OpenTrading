import { getDrawingType, type Drawing, type SerializedDrawing } from '@luxalgo/vela'
import { h, render } from 'vue'
import IconTrash from '@tabler/icons-vue/icons/IconTrash'
import IconTemplate from '@tabler/icons-vue/icons/IconTemplate'
import { cw } from '@/i18n/workspace'
import { applyDrawingTemplate, DuplicateDrawingTemplate, drawingTemplates, removeDrawingTemplate, saveDrawingTemplate } from './drawingTemplates'
import { element, button, iconButton, type Actions } from './drawingSettingsControls'

type TemplateMenuOptions = {
  drawing: Drawing
  currentDrawing: () => SerializedDrawing | undefined
  actions: Pick<Actions, 'restore'>
  isDestroyed: () => boolean
  renderPane: () => void
  close: (commit?: boolean) => void
}

export function renderDrawingFooter(footer: HTMLElement, options: TemplateMenuOptions) {
  const { drawing, currentDrawing, actions, isDestroyed, renderPane, close } = options
  const templates = element('details', 'cw-drawing-template')
  const summary = element('summary', '', cw('drawingTemplate')), chevron = element('span')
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
    const current = currentDrawing()
    if (!current) return
    const fresh = defaults.create({ type: drawing.type, paneId: drawing.paneId, anchors: current.anchors, style: defaults.defaultStyle }).serialize()
    const text = current.text ? { ...(fresh.text ?? { size: 'normal' as const, hAlign: 'center' as const, vAlign: 'center' as const }), value: current.text.value } : fresh.text
    actions.restore({ ...current, style: fresh.style, props: fresh.props, text })
    closeTemplates(); renderPane()
  }
  const populate = (editing = false) => {
    menu.replaceChildren()
    const error = (text: string) => {
      const message = menu.querySelector('.cw-drawing-template-error') ?? element('div', 'cw-drawing-template-error')
      message.setAttribute('role', 'alert')
      message.textContent = text
      menu.append(message)
    }
    if (editing) {
      const name = element('input'); name.type = 'text'; name.required = true; name.maxLength = 80
      name.placeholder = cw('drawingTemplateName'); name.setAttribute('aria-label', cw('drawingTemplateName')); name.dataset.drawingTemplateName = ''
      const save = () => {
        if (!name.value.trim() || !name.reportValidity()) return
        const current = currentDrawing()
        if (!current) return
        try { saveDrawingTemplate(name.value, current); populate(); closeTemplates() }
        catch (cause) {
          error(cw(cause instanceof DuplicateDrawingTemplate ? 'drawingTemplateDuplicate' : 'drawingTemplateSaveFailed'))
          name.focus()
        }
      }
      let composing = false
      name.addEventListener('compositionstart', () => { composing = true })
      name.addEventListener('compositionend', () => { composing = false })
      name.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || composing || event.isComposing || event.keyCode === 229) return
        event.preventDefault()
        if (!event.repeat) save()
      })
      const controls = element('div', 'cw-drawing-template-actions')
      controls.append(button(cw('cancel'), () => populate()), button(cw('save'), save))
      menu.append(name, controls); positionMenu(); queueMicrotask(() => name.focus())
      return
    }
    menu.append(button(cw('drawingTemplateReset'), reset, 'cw-drawing-template-reset'))
    for (const template of drawingTemplates(drawing.type)) {
      const line = element('div', 'cw-drawing-template-item'), label = element('span', '', template.name)
      label.dataset.cwUserText = ''
      const apply = button('', () => {
        const current = currentDrawing()
        if (!current) return
        actions.restore(applyDrawingTemplate(template, current)); closeTemplates(); renderPane()
      })
      apply.title = cw('drawingTemplateApply'); apply.dataset.drawingTemplateApply = template.id; apply.append(label)
      const remove = iconButton(cw('drawingTemplateRemove'), IconTrash, () => {
        try { removeDrawingTemplate(template.id); populate() } catch { error(cw('drawingTemplateRemoveFailed')) }
      })
      remove.dataset.drawingTemplateRemove = template.id; line.append(apply, remove); menu.append(line)
    }
    const saveAs = button(cw('drawingTemplateSaveAs'), () => populate(true)); saveAs.dataset.drawingTemplateSave = ''; menu.append(saveAs)
    positionMenu()
  }
  populate(); templates.addEventListener('toggle', () => {
    if (isDestroyed()) return
    if (templates.open) { populate(); menu.showPopover(); positionMenu() }
    else menu.hidePopover()
  })
  footer.append(templates, button(cw('cancel'), () => close(), 'cw-drawing-cancel'), button(cw('drawingConfirm'), () => close(true), 'cw-drawing-confirm'))
}
