import { layoutForGrid, registerLayout, type LayoutDefinition, type VelaWorkspace } from '@luxalgo/vela/workspace'
import { cw } from './locale'

const reducedId = (count: number, columns: number) => `opentrading-views-${count}-${columns}`
function reducedLayout(count: number, columns: number): LayoutDefinition {
  const rows = Math.ceil(count / columns)
  if (count % columns === 0) return layoutForGrid(rows, columns)
  // A partial last row fills its unused space instead of leaving empty charts.
  const cells = Array.from({ length: count }, (_, index) => ({ id: 'c' + (index + 1), area: 'view' + (index + 1) }))
  return {
    id: reducedId(count, columns), label: cw('chartCount', { count }),
    cols: Array(columns).fill(1), rows: Array(rows).fill(1), cells,
    areas: Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, column) => cells[Math.min(count - 1, row * columns + column)]!.area).join(' ')),
  }
}
export function registerReducedWorkspaceLayouts() {
  // Register all possible reduced shapes before restoring persisted layouts.
  for (let count = 2; count <= 16; count++) for (let columns = Math.ceil(count / 4); columns <= Math.min(4, count); columns++)
    if (count % columns) registerLayout(reducedLayout(count, columns))
}
export function closeWorkspaceCell(workspace: VelaWorkspace, id: string): boolean {
  const cells = workspace.cells(), index = cells.findIndex(cell => cell.id === id)
  if (cells.length <= 1 || index < 0) return false
  const count = cells.length - 1
  const columns = Math.max(Math.ceil(count / 4), Math.min(workspace.layout.cols.length, count))
  const next = reducedLayout(count, columns)
  // setLayout retains the first N identities. Move only the closed chart to the
  // end, preserving the other live instances and their relative order.
  if (workspace.active.id === id) workspace.setActiveCell((cells[index + 1] ?? cells[index - 1])!.id)
  for (let position = index + 1; position < cells.length; position++) workspace.swapCells(id, cells[position]!.id)
  workspace.setLayout(next)
  return true
}
