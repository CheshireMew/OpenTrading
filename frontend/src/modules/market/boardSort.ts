export function nextBoardSort<Field extends string>(
  current: { field: Field; direction: 'asc' | 'desc' }, field: Field,
): { field: Field; direction: 'asc' | 'desc' } {
  return { field, direction: current.field === field && current.direction === 'desc' ? 'asc' : 'desc' }
}
