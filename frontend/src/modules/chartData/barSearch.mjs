// Accepts both millisecond timestamps and BigInt trade IDs.
export function lowerBound(rows, value, select) {
  let low = 0, high = rows.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (select(rows[mid]) < value) low = mid + 1
    else high = mid
  }
  return low
}
