// Previews and background alerts can run before the workspace loads. Wire
// their data requests to the same test responses, even when a case swaps them.
import { chartApi } from '../../src/modules/chartWorkspace/api'
import { historyApi } from '../../src/modules/chartData/history'

historyApi.bars = (...args) => chartApi.bars(...args)
historyApi.replayBars = (...args) => chartApi.replayBars(...args)
export { chartApi }
