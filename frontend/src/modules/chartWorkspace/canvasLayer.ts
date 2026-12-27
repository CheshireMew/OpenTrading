// Renderer instances belong to a single chart pane. Clear in device pixels even
// on frames with no source data, so switching tools never leaves stale marks.
export function createCanvasLayer() {
  let context: CanvasRenderingContext2D | null = null
  return {
    mount(canvas: HTMLCanvasElement) { context = canvas.getContext('2d') },
    clear() {
      if (!context) return null
      const { canvas } = context
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.clearRect(0, 0, canvas.width, canvas.height)
      return context
    },
  }
}

// The caller restores the saved state once it has finished painting this pane.
export function saveLayerContext(
  context: CanvasRenderingContext2D,
  coords: { dpr: number; width: number },
  bounds?: { top: number; height: number },
) {
  context.save()
  context.scale(coords.dpr, coords.dpr)
  if (bounds) {
    context.beginPath()
    context.rect(0, bounds.top, coords.width, bounds.height)
    context.clip()
  }
}
