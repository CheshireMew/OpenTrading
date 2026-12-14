import { readFileSync } from 'node:fs'
import ts from 'typescript'
import * as equityAlias from '../../src/modules/chartData/equityAlias.mjs'
import * as bookLiquidity from '../../src/modules/chartWorkspace/bookLiquidity.mjs'
import * as orderBook from '../../src/modules/chartWorkspace/orderBook.mjs'
import * as intervals from '../../src/modules/chartWorkspace/intervals.mjs'
import * as tickData from '../../src/modules/chartWorkspace/tickData.mjs'

const compiled = new Map()
const root = new URL('../../src/modules/chartWorkspace/', import.meta.url)

// Keep compiled code across cases, but isolate mutable exports and mock boundaries per loader.
export function chartLoader(boundaries = {}, shared = new Map()) {
  const modules = new Map()
  function load(name, parent = root) {
    const url = new URL(name.endsWith('.ts') ? name : name + '.ts', parent)
    const cache = url.pathname.endsWith('/marketObservation.ts') ? shared : modules
    if (cache.has(url.href)) return cache.get(url.href)
    let factory = compiled.get(url.href)
    if (!factory) {
      const source = readFileSync(url, 'utf8')
      const code = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText
      factory = new Function('require', 'exports', code)
      compiled.set(url.href, factory)
    }
    const exports = {}
    cache.set(url.href, exports)
    factory(id => {
      if (Object.hasOwn(boundaries, id)) return boundaries[id]
      if (id === '../chartData/equityAlias.mjs') return equityAlias
      if (id === './bookLiquidity.mjs') return bookLiquidity
      if (id === './orderBook.mjs') return orderBook
      if (id.endsWith('/intervals.mjs')) return intervals
      if (id.endsWith('/tickData.mjs')) return tickData
      if (id === '@/api/workspaceRequest') return { BASE: '/api/v1/chart-workspace' }
      if (id === '@/composables/rememberPreferences') return { rememberPreferences: () => () => {} }
      if (id.startsWith('.')) return load(id, url)
      throw Error('Missing boundary for ' + id + ' in ' + name)
    }, exports)
    return exports
  }
  return load
}
