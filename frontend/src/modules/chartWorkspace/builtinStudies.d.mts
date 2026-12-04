export type BuiltinStudyGroup = 'trend' | 'momentum' | 'volume' | 'volatility'
export interface BuiltinStudy {
  id: string
  key: string
  en: string
  zh: string
  aliases: string
  group: BuiltinStudyGroup
  version: number
  source: string
}
export const BUILTIN_STUDIES: readonly BuiltinStudy[]
export function builtinStudy(id: string): BuiltinStudy | undefined
export function isBuiltinStudyId(id: string): boolean
