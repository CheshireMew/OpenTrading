import { nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, watch, type Ref } from 'vue'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

const modalStack: symbol[] = []
const modalHosts = new Map<symbol, HTMLElement>()
export const activeModalHost = ref<HTMLElement | null>(null)
const modalLayers = new Map<HTMLElement, string>()
const syncModalHost = () => {
  activeModalHost.value = modalHosts.get(modalStack[modalStack.length - 1]!) ?? null
  const activeLayers = new Map<HTMLElement, number>()
  for (const [index, id] of modalStack.entries()) {
    let layer = modalHosts.get(id)
    if (!layer) continue
    // Raise the backdrop as well as the panel: a child's z-index cannot escape
    // a lower parent stacking context. Inline drawers keep their page layering.
    while (layer.parentElement && layer.parentElement !== document.body && getComputedStyle(layer).position !== 'fixed') layer = layer.parentElement
    if (layer.id === 'app' || !layer.style ||
      (layer.parentElement !== document.body && getComputedStyle(layer).position !== 'fixed')) continue
    if (!modalLayers.has(layer)) modalLayers.set(layer, layer.style.zIndex)
    activeLayers.set(layer, 1000 + index * 10)
  }
  for (const [layer, original] of modalLayers) {
    const order = activeLayers.get(layer)
    if (order !== undefined) layer.style.zIndex = String(order)
    else { layer.style.zIndex = original; modalLayers.delete(layer) }
  }
}
let unlockedBodyOverflow = ''
const isolatedElements = new Map<HTMLElement, { owners: number; inert: boolean }>()
const inactiveDialogRoots = new WeakMap<HTMLElement, number>()

export const useModalDialog = (
  open: Readonly<Ref<boolean>>,
  close: () => void,
  initialFocus?: Readonly<Ref<HTMLElement | null | undefined>>,
) => {
  const dialogRef = ref<HTMLElement | null>(null)
  const modalId = Symbol('modal')
  const pageActive = ref(true)
  let previouslyFocused: HTMLElement | null = null
  let active = false
  const background = new Set<HTMLElement>()
  let inactiveRoot: HTMLElement | null = null

  const restoreDialogRoot = () => {
    if (!inactiveRoot) return
    const owners = (inactiveDialogRoots.get(inactiveRoot) ?? 1) - 1
    if (owners > 0) inactiveDialogRoots.set(inactiveRoot, owners)
    else {
      inactiveDialogRoots.delete(inactiveRoot)
      inactiveRoot.removeAttribute('data-page-dialog-inactive')
    }
    inactiveRoot = null
  }

  const hideDialogRoot = () => {
    let root = dialogRef.value
    if (!root) return
    while (root.parentElement && root.parentElement !== document.body) root = root.parentElement
    if (root.parentElement !== document.body || root.id === 'app' || root === inactiveRoot) return
    restoreDialogRoot()
    inactiveRoot = root
    inactiveDialogRoots.set(root, (inactiveDialogRoots.get(root) ?? 0) + 1)
    root.setAttribute('data-page-dialog-inactive', '')
  }

  const isolateBackground = () => {
    let current = dialogRef.value
    while (current?.parentElement) {
      for (const sibling of Array.from(current.parentElement.children)) {
        if (!(sibling instanceof HTMLElement) || sibling === current || /^(SCRIPT|STYLE|LINK)$/.test(sibling.tagName)) continue
        const saved = isolatedElements.get(sibling) ?? { owners: 0, inert: sibling.inert }
        saved.owners += 1
        isolatedElements.set(sibling, saved)
        sibling.inert = true
        background.add(sibling)
      }
      current = current.parentElement
    }
  }

  const releaseBackground = () => {
    for (const element of background) {
      const saved = isolatedElements.get(element)
      if (!saved || --saved.owners > 0) continue
      element.inert = saved.inert
      isolatedElements.delete(element)
    }
    background.clear()
  }

  const isTopmost = () => modalStack[modalStack.length - 1] === modalId

  const focusableElements = () => (
    Array.from(dialogRef.value?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [])
      .filter((element) => !element.hasAttribute('disabled')
        && element.tabIndex >= 0
        && !element.closest('[inert], [aria-hidden="true"]')
        && element.getClientRects().length > 0
        && getComputedStyle(element).visibility !== 'hidden')
  )

  const handleKeydown = (event: KeyboardEvent) => {
    if (!active || !isTopmost()) return
    if (event.key === 'Escape') {
      // A nested popover handles Escape before the surrounding dialog closes.
      const popover = event.target instanceof Element
        ? event.target.closest('[popover]:popover-open, .vela-menu[data-state="open"], .vela-dialog') : null
      if (popover && dialogRef.value?.contains(popover)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      close()
      return
    }
    if (event.key !== 'Tab') return

    const focusable = focusableElements()
    if (!focusable.length) {
      event.preventDefault()
      dialogRef.value?.focus()
      return
    }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (!dialogRef.value?.contains(document.activeElement)) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
    } else if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.value)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const deactivate = (restorePreviousFocus = true) => {
    if (!active) return
    const restoreFocus = restorePreviousFocus && isTopmost()
    active = false
    releaseBackground()
    window.removeEventListener('keydown', handleKeydown, true)
    const index = modalStack.indexOf(modalId)
    if (index >= 0) modalStack.splice(index, 1)
    modalHosts.delete(modalId)
    syncModalHost()
    if (!modalStack.length) document.body.style.overflow = unlockedBodyOverflow
    const returnTarget = previouslyFocused
    const remainingTop = modalStack[modalStack.length - 1]
    // Vue must first remove the background's inert attribute. Focusing while
    // it is still inert silently sends keyboard users back to the body.
    if (restoreFocus) void nextTick(() => {
      if (!active && remainingTop === modalStack[modalStack.length - 1] && returnTarget?.isConnected) {
        returnTarget.focus({ preventScroll: true })
      }
    })
    previouslyFocused = null
  }

  watch([open, pageActive, dialogRef], async ([isOpen, isPageActive]) => {
    if (!isOpen || !isPageActive) {
      deactivate(isPageActive)
      if (!isPageActive) hideDialogRoot()
      else restoreDialogRoot()
      return
    }
    restoreDialogRoot()
    if (dialogRef.value) { modalHosts.set(modalId, dialogRef.value); syncModalHost() }
    if (active) return
    active = true
    window.dispatchEvent(new Event('opentrading:modal-open'))
    previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!modalStack.length) unlockedBodyOverflow = document.body.style.overflow
    modalStack.push(modalId)
    syncModalHost()
    document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', handleKeydown, true)
    await nextTick()
    if (!open.value || !pageActive.value || !active || !isTopmost()) return
    isolateBackground()
    const firstFocusable = initialFocus?.value ?? focusableElements()[0]
    if (firstFocusable) firstFocusable.focus()
    else dialogRef.value?.focus()
  }, { immediate: true })

  onActivated(() => { pageActive.value = true })
  onDeactivated(() => {
    pageActive.value = false
    deactivate(false)
    hideDialogRoot()
  })

  onBeforeUnmount(() => {
    deactivate()
    restoreDialogRoot()
  })

  return { dialogRef }
}
