import type { WorkspaceDocument, WorkspaceWrite } from '../chartWorkspace/generatedContracts'
import { ApiRequestError } from '@/api/request'
import { request } from '@/api/workspaceRequest'
import { PUBLIC_SITE } from '@/app/publicSite'
import { cw } from '@/i18n/workspace'
import { isBuiltinStudyId } from '../chartData/builtinStudies.mjs'
import { createBrowserDocuments, type BrowserDocumentKind } from './browserDocuments'

export type DocumentKind = BrowserDocumentKind
export const browserWorkspaceDocuments = createBrowserDocuments({
  list: kind => request<WorkspaceDocument[]>(PUBLIC_SITE ? `/defaults/${kind}` : `/${kind}`),
  version: (kind, id, version) => request<WorkspaceDocument>(`/${kind}/${encodeURIComponent(id)}?version=${version}`),
})
const pendingWrites = new Set<Promise<WorkspaceDocument>>()
export const waitForWorkspaceWrites = () => Promise.allSettled([...pendingWrites])
export async function saveDocument(kind:DocumentKind,id:string,body:WorkspaceWrite) {
  if (kind === 'scripts' && isBuiltinStudyId(id)) throw new ApiRequestError(cw('builtinStudyCopy'), { status: 409 })
  const pending=browserWorkspaceDocuments.save(kind,id,body)
  pendingWrites.add(pending)
  try{return await pending}finally{pendingWrites.delete(pending)}
}
