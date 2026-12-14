// Exchange tickers can be ambiguous. Only explicit equity IDs and aliases
// are case-insensitive. The caller owns any fallback by bare ticker.
export function equityAliasFor(ticker) {
  const name = ticker.toLowerCase()
  return symbol => (symbol.market === 'stock' || symbol.market === 'etf') &&
    (symbol.id.toLowerCase() === name || symbol.aliases?.some(alias => alias.toLowerCase() === name))
}
