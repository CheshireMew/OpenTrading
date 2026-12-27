import type { ChartSymbol, ChartQuote, PineRun, PineRunRequest, PineRecords, PineCapabilities, PatternSearchJob, PatternSearchRequest, PineRunPage, PineRunDeleteResponse, FundingSettlements } from './generatedContracts'
import type { PineHistoryQuery } from '@/modules/personal/browserPineStore'
import { ApiRequestError } from '@/api/request'
import { browserWorkspaceDocuments, waitForWorkspaceWrites, saveDocument, type DocumentKind } from '../personal/workspaceDocuments'
import { builtinStudyDocuments, builtinStudyDocument } from './builtinStudyDocuments'
import { isBuiltinStudyId } from './builtinStudies.mjs'
import { cw } from './locale'
import { PUBLIC_SITE } from '@/app/publicSite'
import { browserPineRuns } from './browserPineRuns'
import { request } from '@/api/workspaceRequest'
import { historyApi, marketPage } from '../chartData/history'
import { createSymbolRequests } from './symbolRequests'
import {computeBrowserTechnical,type TechnicalResult} from './browserTechnical'
import type {TechnicalSpec} from './technicalConditions.mjs'
import type {ChartTrades,ChartTickBars} from './generatedContracts'
import type {ChartFootprints,FootprintRequest} from './generatedContracts'
export type * from './generatedContracts'
export { BASE, request } from '@/api/workspaceRequest'
export { browserWorkspaceDocuments, waitForWorkspaceWrites, type DocumentKind }

const symbols = createSymbolRequests((symbol, wait) => {
  const query = new URLSearchParams()
  if (symbol) query.set('symbol', symbol)
  if (wait) query.set('wait', 'true')
  return request<ChartSymbol[]>('/symbols' + (query.size ? '?' + query : ''), {}, 90_000)
})

export const chartApi = Object.assign({}, historyApi, {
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
  trades: (query:{symbol:string;limit?:number;before?:string;after?:string},signal?:AbortSignal)=>marketPage<ChartTrades>('/trades', query, signal),
  tickBars: (query:{symbol:string;timeframe:'1T'|'10T'|'100T'|'1000T';limit?:number;before?:string;end?:number;through?:string;boundary?:'closed'|'asof'|'containing'},signal?:AbortSignal)=>marketPage<ChartTickBars>('/tick-bars', query, signal),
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
})
