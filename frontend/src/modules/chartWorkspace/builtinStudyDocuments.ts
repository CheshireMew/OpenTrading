import i18n from '@/i18n'
import type { WorkspaceDocument } from './generatedContracts'
import { BUILTIN_STUDIES, builtinStudy, type BuiltinStudy } from './builtinStudies.mjs'

export const builtinStudyName = (study: BuiltinStudy) => i18n.global.locale.value.startsWith('zh') ? study.zh : study.en
const document = (study: BuiltinStudy): WorkspaceDocument => ({
  id: study.id, name: builtinStudyName(study), version: study.version, updated_at: 0, readonly: true,
  data: { source: study.source, language: 'pine' },
})
export const builtinStudyDocuments = () => BUILTIN_STUDIES.map(document)
export function builtinStudyDocument(id: string, version?: number) {
  const study = builtinStudy(id)
  return study && (version === undefined || version === study.version) ? document(study) : undefined
}
