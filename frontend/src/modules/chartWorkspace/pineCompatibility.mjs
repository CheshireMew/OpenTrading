import { linkPineLibraries } from './pineLibraries.mjs'
import {maskPineCode} from './pineLibrarySyntax.mjs'
export const PINE_ENGINE_VERSION = '0.9.34'
export const unsupported = []

// Preserve offsets and newlines for diagnostics, but ignore comments and literals.
export function codeOnly(source) {
  return maskPineCode(source)
}
export function checkPine(source,libraries) {
  const version = source.match(/^\s*\/\/@version\s*=\s*(\d+)/m)
  if (!version || !['5', '6'].includes(version[1])) throw new Error('请使用带有 //@version=5 或 //@version=6 声明的 Pine 脚本')
  const code = codeOnly(source)
  linkPineLibraries(source, code,libraries)
  for (const [pattern, explanation] of unsupported) {
    const match = new RegExp(pattern,'m').exec(code)
    if (match) {
      const before = source.slice(0, match.index)
      const line = before.split('\n').length
      const column = match.index - before.lastIndexOf('\n')
      const error = new Error(`${explanation}（第 ${line} 行，第 ${column} 列）`)
      Object.assign(error, {line, column})
      throw error
    }
  }
}

export function linkPine(source) { return linkPineLibraries(source, codeOnly(source)) }

export function pineError(value) {
  const original = value instanceof Error ? value : new Error(typeof value === 'string' ? value : value?.message ?? String(value))
  const location = original.message.match(/\bat (\d+):(\d+)\b|\bline (\d+)(?:[:,] (?:column )?(\d+))?/i)
  const line = value?.line ?? (location ? Number(location[1] ?? location[3]) : undefined)
  const column = value?.column ?? (location ? Number(location[2] ?? location[4] ?? 1) : undefined)
  if (line) Object.assign(original, {line, column})
  if (/^Failed to transpile/.test(original.message))
    original.message = `脚本编译失败${line ? `（第 ${line} 行，第 ${column} 列）` : ''}：${original.message}`
  return original
}
