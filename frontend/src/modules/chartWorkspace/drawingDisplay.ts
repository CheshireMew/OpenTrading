import type { Vela } from '@luxalgo/vela'
import { registerStatePersistence } from '@luxalgo/vela/plugin'
import { setWorkspaceIndicatorsHidden, workspaceIndicatorsHidden } from './indicatorVisibility'

export type DrawingDisplay = {
  readonly hidden: boolean
  readonly locked: boolean
  apply: (state: { hidden: boolean; locked: boolean }) => void
  pointAt: (clientX: number, clientY: number) => { time: number; price: number; paneId: string } | null
  settingsEdit?: (id: string, phase: 'begin' | 'end', commit?: boolean) => void
}
export const drawingDisplay = (chart: Vela) => chart.renderer.get('opentrading.drawingDisplay') as DrawingDisplay | null

// Global toolbar switches are separate from each object's own visibility and
// lock. Turning them off restores the individual states, including hidden studies
// and studies scoped to a different timeframe.
registerStatePersistence({
  key: 'opentrading.drawing-display', scope: 'cell',
  serialize: ({ chart }) => {
    const display = drawingDisplay(chart)
    return display ? { version: 1, hidden: display.hidden, locked: display.locked, indicatorsHidden: workspaceIndicatorsHidden(chart) } : undefined
  },
  restore: (payload, { chart }) => {
    if (!payload || typeof payload !== 'object') return
    const saved = payload as Record<string, unknown>
    if (saved.version !== 1 || typeof saved.hidden !== 'boolean' || typeof saved.locked !== 'boolean' || typeof saved.indicatorsHidden !== 'boolean') return
    drawingDisplay(chart)?.apply({ hidden: saved.hidden, locked: saved.locked })
    setWorkspaceIndicatorsHidden(chart, saved.indicatorsHidden)
  },
})
