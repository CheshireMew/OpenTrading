import type { ChartSymbol, ChartBars, ChartQuote, WorkspaceDocument, WorkspaceWrite, PineRun, PineRunRequest, PineRecords, PineCapabilities, PatternSearchJob, PatternSearchRequest, PineRunPage, PineRunDeleteResponse, FundingSettlements } from './generatedContracts'
import type { PineHistoryQuery } from '@/modules/personal/browserPineStore'
import { ApiRequestError } from '@/api/request'
import { createBrowserDocuments } from './browserDocuments'
import { builtinStudyDocuments, builtinStudyDocument } from './builtinStudyDocuments'
import { isBuiltinStudyId } from './builtinStudies.mjs'
import { cw } from './locale'
import { PUBLIC_SITE } from '@/app/publicSite'
import { browserPineRuns } from './browserPineRuns'
import { createBarRequests } from './barRequests'
import { createSymbolRequests } from './symbolRequests'
import {computeBrowserTechnical,type TechnicalResult} from './browserTechnical'
import type {TechnicalSpec} from './technicalConditions.mjs'
import type {ChartTrades,ChartTickBars} from './generatedContracts'
import type {ChartFootprints,FootprintRequest} from './generatedContracts'
export type * from './generatedContracts'
export const BASE = '/api/v1/chart-workspace'
export async function request<T>(path:string, init:RequestInit = {}, timeoutMs = 30_000):Promise<T> {
  const controller = new AbortController()
  const stop = () => controller.abort(init.signal?.reason)
  if (init.signal?.aborted) stop(); else init.signal?.addEventListener('abort', stop, { once:true })
  const timer = setTimeout(() => controller.abort(new Error(`timeout of ${timeoutMs}ms exceeded`)), timeoutMs)
  try {
  const response = await fetch(BASE + path, { ...init, signal:controller.signal, headers:{'Content-Type':'application/json', ...init.headers} })
  const body = await response.text()
  let payload: any
  try { payload = body ? JSON.parse(body) : null } catch {
    throw new ApiRequestError('Invalid server response', { status: response.ok ? 502 : response.status })
  }
  if (!response.ok) throw new ApiRequestError(typeof payload?.detail === 'string' ? payload.detail : 'Request failed', {
    status: response.status, payload: typeof payload?.detail === 'string' ? { detail: payload.detail } : null,
  })
  if (response.status === 204) return undefined as T
  if (payload === null) throw new ApiRequestError('Empty server response', { status: 502 })
  return payload as T
  } catch (cause) {
    if (controller.signal.aborted) throw controller.signal.reason ?? cause
    throw cause
  } finally { clearTimeout(timer); init.signal?.removeEventListener('abort', stop) }
}
export type DocumentKind = 'layouts'|'watchlists'|'scripts'
export const browserWorkspaceDocuments = createBrowserDocuments({
  list: kind => request<WorkspaceDocument[]>(PUBLIC_SITE ? `/defaults/${kind}` : `/${kind}`),
  version: (kind, id, version) => request<WorkspaceDocument>(`/${kind}/${encodeURIComponent(id)}?version=${version}`),
})
const pendingWrites = new Set<Promise<WorkspaceDocument>>()
export const waitForWorkspaceWrites = () => Promise.allSettled([...pendingWrites])
async function saveDocument(kind:DocumentKind,id:string,body:WorkspaceWrite) {
  if (kind === 'scripts' && isBuiltinStudyId(id)) throw new ApiRequestError(cw('builtinStudyCopy'), { status: 409 })
  const pending=browserWorkspaceDocuments.save(kind,id,body)
  pendingWrites.add(pending)
  try{return await pending}finally{pendingWrites.delete(pending)}
}
const marketBars = createBarRequests((query, signal) => request<ChartBars>('/bars?' + new URLSearchParams(
  Object.entries(query).map(([key,value])=>[key,String(value)])), { signal }, 120_000))
const replayBars = createBarRequests((query, signal) => request<ChartBars>('/replay/bars?' + new URLSearchParams(
  Object.entries(query).map(([key,value])=>[key,String(value)])), { signal }, 120_000), { historical: true })
const symbols = createSymbolRequests((symbol, wait) => {
  const query = new URLSearchParams()
  if (symbol) query.set('symbol', symbol)
  if (wait) query.set('wait', 'true')
  return request<ChartSymbol[]>('/symbols' + (query.size ? '?' + query : ''), {}, 90_000)
})

export const chartApi = {
  derivatives:(symbol:string,hours:1|4|24|168=24,at?:number,signal?:AbortSignal)=>request<import('./generatedContracts').ChartDerivatives>('/derivatives?'+new URLSearchParams({symbol,hours:String(hours),...(at===undefined?{}:{at:String(at)})}),{signal},180_000),
  trackDerivatives:(symbol:string,signal?:AbortSignal)=>request<import('./generatedContracts').DerivativesCollection>('/derivatives/track?'+new URLSearchParams({symbol}),{method:'POST',signal}),
  intervalWindow:(symbol:string,timeframe:string,time:number,signal?:AbortSignal)=>request<{time:number;closeTime:number}>('/interval-window?'+new URLSearchParams({symbol,timeframe,time:String(time)}),{signal}),
  previewTechnical: (symbol:string,spec:TechnicalSpec,signal?:AbortSignal) => PUBLIC_SITE ? computeBrowserTechnical(symbol,spec,{signal,adopt:true}) : request<TechnicalResult>('/technical-alerts/preview',{method:'POST',body:JSON.stringify({symbol,spec}),signal},300_000),
  startPatternSearch: (body: PatternSearchRequest, signal?: AbortSignal) => request<PatternSearchJob>('/pattern-searches', { method: 'POST', body: JSON.stringify(body), signal }, 90_000),
  patternSearch: (id: string) => request<PatternSearchJob>(`/pattern-searches/${encodeURIComponent(id)}`),
  cancelPatternSearch: (id: string) => request<PatternSearchJob>(`/pattern-searches/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  capabilities: () => request<PineCapabilities>('/capabilities'),
  searchSymbols: (query: string, signal?: AbortSignal) => request<ChartSymbol[]>(
    '/symbols/search?' + new URLSearchParams({ query }), { signal }, 90_000),
  symbols,
  bars: marketBars.load,
  cachedBars: marketBars.peek,
  replayBars: replayBars.load,
  trades: (query:{symbol:string;limit?:number;before?:string;after?:string},signal?:AbortSignal)=>request<ChartTrades>('/trades?'+new URLSearchParams(Object.entries(query).filter(([,value])=>value!==undefined).map(([key,value])=>[key,String(value)])),{signal},120_000),
  tickBars: (query:{symbol:string;timeframe:'1T'|'10T'|'100T'|'1000T';limit?:number;before?:string;end?:number;through?:string;boundary?:'closed'|'asof'|'containing'},signal?:AbortSignal)=>request<ChartTickBars>('/tick-bars?'+new URLSearchParams(Object.entries(query).filter(([,value])=>value!==undefined).map(([key,value])=>[key,String(value)])),{signal},120_000),
  footprints:(body:FootprintRequest,signal?:AbortSignal)=>request<ChartFootprints>('/footprints',{method:'POST',body:JSON.stringify(body),signal},300_000),
  funding: (symbol: string, start: number, end: number, signal?: AbortSignal) => request<FundingSettlements>('/funding?' + new URLSearchParams({ symbol, start: String(start), end: String(end) }), { signal }, 90_000),
  quotes: (symbols:string[], signal?:AbortSignal) => request<ChartQuote[]>('/quotes?'+new URLSearchParams({symbols:symbols.join(',')}),{signal},120_000),
  documents: async (kind:DocumentKind) => {
    await waitForWorkspaceWrites()
    const documents = await browserWorkspaceDocuments.list(kind)
    return kind === 'scripts' ? [...documents.filter(item => !isBuiltinStudyId(item.id)), ...builtinStudyDocuments()] : documents
  },
  document: async (kind:DocumentKind,id:string,version?:number) => {
    if (kind !== 'scripts' || !isBuiltinStudyId(id)) return browserWorkspaceDocuments.get(kind,id,version)
    const document = builtinStudyDocument(id,version)
    if (!document) throw new ApiRequestError(cw('builtinStudyMissing'), { status: 404 })
    return document
  },
  save: saveDocument,
  remove: async (kind:DocumentKind,id:string,version:number) => {
    if (kind === 'scripts' && isBuiltinStudyId(id)) throw new ApiRequestError(cw('builtinStudyRemove'), { status: 409 })
    await waitForWorkspaceWrites();return browserWorkspaceDocuments.remove(kind,id,version)
  },
  runs: () => request<PineRun[]>('/pine-runs'),
  runPage: (query: PineHistoryQuery = {}) => request<PineRunPage>('/pine-runs/page?' + new URLSearchParams(
    Object.entries(query).filter(([, value]) => value !== undefined && value !== '').map(([key, value]) => [key, String(value)]))),
  removeRuns: (ids: string[]) => request<PineRunDeleteResponse>('/pine-runs/delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  run: (body:PineRunRequest) => request<PineRun>('/pine-runs',{method:'POST',body:JSON.stringify(body)}),
  getRun: (id:string) => request<PineRun>(`/pine-runs/${id}`),
  cancel: (id:string) => request<PineRun>(`/pine-runs/${id}/cancel`,{method:'POST'}),
  rerun: (id:string) => request<PineRun>(`/pine-runs/${id}/rerun`,{method:'POST'}),
  records: (id:string,kind:string,offset=0,limit=200,sampled=false) => request<PineRecords>(`/pine-runs/${id}/records?${new URLSearchParams({kind,offset:String(offset),limit:String(limit),sampled:String(sampled)})}`),
  ...(PUBLIC_SITE ? browserPineRuns : {}),
}
