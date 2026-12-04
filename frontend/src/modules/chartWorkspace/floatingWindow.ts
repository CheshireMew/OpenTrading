import { nextTick, ref, watch, type Ref } from 'vue'

type PictureInPicture = {
  requestWindow: (options: { width: number; height: number }) => Promise<Window>
}

export function createChartFloatingWindow(deps: {
  title: Readonly<Ref<string>>
  mount: (document: Document) => { resize: () => void; dispose: () => void }
  changed: () => void
  onError: (error: unknown) => void
}) {
  const api = (window as Window & { documentPictureInPicture?: PictureInPicture }).documentPictureInPicture
  const supported = window.isSecureContext && typeof api?.requestWindow === 'function'
  const active = ref(false), opening = ref(false)
  let floating: Window | undefined, cleanup: (() => void) | undefined
  let disposed = false, generation = 0

  function close() {
    generation++
    const current = floating
    cleanup?.()
    current?.close()
  }

  async function open() {
    if (disposed || opening.value || !supported || !api) return
    if (floating && !floating.closed) { floating.focus(); return }
    const version = ++generation
    opening.value = true
    let requested: Window | undefined
    try {
      // This call must remain directly inside the button's user activation.
      const pip = requested = await api.requestWindow({ width: 640, height: 420 })
      if (disposed || version !== generation || pip.closed) { pip.close(); return }
      const source = window.document, target = pip.document
      floating = pip
      const copiedStyles: Node[] = []
      let headObserver: MutationObserver | undefined, rootObserver: MutationObserver | undefined
      let stopTitle: (() => void) | undefined
      let view: ReturnType<typeof deps.mount> | undefined
      const resize = () => view?.resize()
      const cleanupView = () => {
        if (floating !== pip) return
        headObserver?.disconnect(); rootObserver?.disconnect(); stopTitle?.()
        pip.removeEventListener('resize', resize)
        pip.removeEventListener('pagehide', cleanupView)
        view?.dispose()
        floating = undefined; cleanup = undefined; active.value = false
        deps.changed()
      }
      cleanup = cleanupView
      pip.addEventListener('pagehide', cleanupView, { once: true })
      pip.addEventListener('resize', resize)

      const base = target.createElement('base')
      base.href = source.baseURI
      target.head.append(base)
      const syncStyles = () => {
        for (const node of copiedStyles.splice(0)) node.parentNode?.removeChild(node)
        for (const node of source.querySelectorAll('style, link[rel="stylesheet"]')) {
          const copy = node.cloneNode(true)
          target.head.append(copy); copiedStyles.push(copy)
        }
      }
      const syncAppearance = () => {
        for (const attribute of ['class', 'style', 'lang', 'dir']) {
          const value = source.documentElement.getAttribute(attribute)
          if (value === null) target.documentElement.removeAttribute(attribute)
          else target.documentElement.setAttribute(attribute, value)
        }
      }
      syncStyles(); syncAppearance()
      headObserver = new MutationObserver(syncStyles)
      headObserver.observe(source.head, { childList: true, subtree: true, characterData: true, attributes: true })
      rootObserver = new MutationObserver(syncAppearance)
      rootObserver.observe(source.documentElement, { attributes: true })
      target.title = deps.title.value
      stopTitle = watch(deps.title, title => { target.title = title })
      target.body.classList.add('cw-floating-document')
      view = deps.mount(target)
      active.value = true
      deps.changed()
      await nextTick()
      if (floating === pip) view.resize()
    } catch (error) {
      cleanup?.(); requested?.close()
      if (!disposed && version === generation) deps.onError(error)
    } finally {
      opening.value = false
    }
  }

  function dispose() { disposed = true; close() }
  return { supported, active, opening, open, close, dispose }
}
