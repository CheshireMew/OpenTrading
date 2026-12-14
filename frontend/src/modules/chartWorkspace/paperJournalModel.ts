import { paperCopy, paperUnit, recordProfit, type PaperRecord, type PaperMode } from '../paper/records'
export * from '../paper/records'

/** Partial exits belong to one entry; win rate counts fully closed entries only. */
export function paperSummary(records: PaperRecord[]) {
  const units = new Map<string, { mode: PaperMode; unit: string; realized: number; closed: number; wins: number; losses: number; breakeven: number }>()
  for (const record of records) {
    const unit = paperUnit(record), key = record.mode + ':' + unit
    const row = units.get(key) ?? { mode: record.mode, unit, realized: 0, closed: 0, wins: 0, losses: 0, breakeven: 0 }
    const profit = recordProfit(record)
    row.realized += profit
    if (record.state === 'closed') { row.closed++; if (profit > 0) row.wins++; else if (profit < 0) row.losses++; else row.breakeven++ }
    units.set(key, row)
  }
  return [...units.values()].map(row => ({ ...row, winRate: row.closed ? row.wins / row.closed : null }))
}

export function paperJournalExport(records: PaperRecord[]) {
  return { format: 'opentrading-paper-journal', version: 1, createdAt: Date.now(),
    execution: { fees: 'Per-order simulated maker/taker rates; legacy entries default to zero.', slippage: 'Configured adverse percentage on market and stop fills, excluded from limit fills.',
      book:'Optional live Binance top-20 liquidity, with actual level prices/quantities and taker fees. One snapshot sequence is consumed once; a newer exchange sequence supplies a new visible book. Market/stop entries cancel unfilled quantity; limit remainders and triggered protective stops persist. No queue position or historical book is reconstructed.',
      spread:'Configured total bid/ask percentage around the observed chart quote. Buy at ask, sell at bid. This is a simulation, not a historical order book.',
      impact:'Market/stop fills use size impact N/(99D+N), where N is quote notional and D is configured impactDepth; zero disables it. Impact is 1% at N=D. Price costs are included in fill prices and not deducted again.',
      funding: 'Actual Binance perpetual settlement rates and mark prices, when enabled. Positive payments debit the account.', offlineExecution: false,
      replayIntrabarRule: 'Stops before targets when OHLC order is ambiguous; historical replay is not tick data.',
      timestamps: 'Unix milliseconds; event time is market/replay time, recordedAt is browser wall time.',
      returns: 'Net of price costs, entry/exit fees and funding; scale-ins use weighted average cost. Cash books reserve full notional; isolated books reserve entry notional / leverage; cross initial margin uses current notional / leverage and reservations include opening price losses. Entry fees are charged immediately. Cross equity shares same-currency balances and non-isolated P&L, excluding isolated collateral. Maintenance plus estimated close execution costs and fees determine liquidation. Liquidation cancels additions and uses available fresh quotes; gaps can exceed collateral. Quote currencies have independent balances.' },
    summary: paperSummary(records), records: paperCopy(records) }
}
