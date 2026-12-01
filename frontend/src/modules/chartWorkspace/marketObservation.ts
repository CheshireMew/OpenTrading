// Causal order belongs to the original transport request, including cache hits.
// Wall clock timestamps can tie or change; this counter orders work in this tab.
let sequence = 0
const responses = new WeakMap<object, number>()
export const nextMarketOrder = () => ++sequence
export const marketOrder = () => sequence
export const recordMarketResponse = <T extends object>(response: T, order: number): T => {
  responses.set(response, order)
  return response
}
export const marketResponseOrder = (response: object) => responses.get(response)
