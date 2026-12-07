export interface SymbolSearchFields {
  codes: readonly string[]
  names?: readonly string[]
  aliases?: readonly string[]
  context?: readonly string[]
}

const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
const compactCode = (value: string) => value.replace(/[\s/_-]/g, '')

export function symbolSearchCodes(symbol: string, name: string): string[] {
  const codes = [symbol]
  for (const value of [symbol, name]) {
    const pair = /^([^/\s]+)\s*\/\s*([^/\s:]+)(?::[a-z_]+)?$/i.exec(value)
    if (pair) codes.push(`${pair[1]}/${pair[2]}`, pair[1]!)
  }
  return codes
}

// Lower ranks are stronger matches. Keep market/source text below asset identity.
export function symbolSearchRank(query: string, fields: SymbolSearchFields): number | undefined {
  const needle = normalize(query)
  if (!needle) return 0
  const codes = fields.codes.map(normalize).filter(Boolean)
  const names = (fields.names ?? []).map(normalize).filter(Boolean)
  const aliases = (fields.aliases ?? []).map(normalize).filter(Boolean)
  const context = (fields.context ?? []).map(normalize).filter(Boolean)
  const compactCodes = codes.map(compactCode)
  function rank(text: string): number | undefined {
    const compact = compactCode(text)
    if (codes.includes(text) || compact && compactCodes.includes(compact)) return 0
    if (names.includes(text) || aliases.includes(text)) return 1
    if (codes.some(code => code.startsWith(text)) || compact && compactCodes.some(code => code.startsWith(compact))) return 2
    if ([...names, ...aliases].some(value => value.startsWith(text))) return 3
    if (codes.some(code => code.includes(text)) || compact && compactCodes.some(code => code.includes(compact))) return 4
    if (names.some(name => name.includes(text))) return 5
    if (aliases.some(alias => alias.includes(text))) return 6
    if (context.some(value => value.includes(text))) return 7
  }
  const phraseRank = rank(needle)
  if (phraseRank !== undefined) return phraseRank
  const words = needle.split(' ')
  if (words.length > 1 && words.every(word => rank(word) !== undefined)) return 8
}
