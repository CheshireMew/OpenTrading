import type { createWorkspaceChart } from '../workspaceChart'
import type { createWorkspaceAlerts } from '../workspaceAlerts'
import type { createWorkspaceLayouts } from '../workspaceLayouts'
import type { PineDocuments } from '../pineDocuments'
import type { WorkspaceWatchlists } from '../workspaceWatchlists'

export type Controllers = {
  chart: ReturnType<typeof createWorkspaceChart>
  layouts: ReturnType<typeof createWorkspaceLayouts>
  alerts: ReturnType<typeof createWorkspaceAlerts>
  lists: WorkspaceWatchlists
  documents: PineDocuments
  ready: Readonly<Record<'scripts' | 'watchlists' | 'layouts', boolean>>
  active: () => boolean
}

export class CommandError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) { super(message) }
}
export function ensure(condition: unknown, message: string, code='invalid_input'): asserts condition {
  if (!condition) throw new CommandError(code, message)
}
export const copy = <T>(value:T):T => JSON.parse(JSON.stringify(value))
export function current(ctx:Controllers) {
  ensure(ctx.active() && ctx.chart.workspace.value, 'Chart tab is unavailable', 'disconnected')
  return ctx.chart.workspace.value
}
export function timestamp(value:string|number) {
  const ms = typeof value==='number' || /^\d+$/.test(value) ? Number(value) : Date.parse(value + (/T/.test(value) && !/Z$|[+-]\d\d:\d\d$/.test(value) ? 'Z' : ''))
  ensure(Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime()), 'Expected UTC timestamp or milliseconds')
  return ms
}
