import { runPineComputation } from './pineComputation.mjs'
import {runTechnicalComputation} from './technicalComputation.mjs'
import {loadPineInput} from './pineInput.mjs'

self.onmessage = async ({ data }) => {
  try {
    if (data.loadHistory) {
      const input = await loadPineInput(data.request, data.api, (progress: unknown) => postMessage({type:'progress',value:{runId:data.runId,progress}}))
      Object.assign(data, input)
      postMessage({type:'progress',value:{runId:data.runId,progress:{phase:'computing',mode:'indeterminate',completed:null,total:null,unit:null}}})
    }
    const previous=data.minuteSeed
    delete data.minuteSeed
    const minuteCache={value:previous}
    const result = await (data.technicalSpec?runTechnicalComputation:runPineComputation)(data, {
      minuteCache,
      reportOnly: true,
      write: (name: string, value: unknown) => { if (name === 'progress.json') postMessage({ type: 'progress', value }) },
      hash: async (value: unknown) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))))).map(byte => byte.toString(16).padStart(2, '0')).join(''),
    })
    const minuteSeed=minuteCache.value!==previous?minuteCache.value:undefined
    postMessage({ type: 'completed', result, minuteSeed }, {transfer:minuteSeed?[minuteSeed.data.buffer]:[]})
  } catch (error) { postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) }) }
}
