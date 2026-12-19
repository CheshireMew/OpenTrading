import { createBrowserPineStore, restorePineRun, PINE_STORES, type SavedPineRun } from './browserPineStore'
import { createBrowserNotificationStore } from './browserNotificationStore'
import { personalDatabase, personalTransaction } from './browserDatabase'
import { RESEARCH_STORES, researchTransaction, researchSnapshot, restoreResearch } from './browserResearchStore'
import type { ResearchState } from './researchSchema'
import { paperStore, restorePaperRecords } from './browserPaperStore'
import { PAPER_TRADES_STORE, type PaperRecord } from '../paper/records'

export const browserPineStore = createBrowserPineStore(personalDatabase)
export const browserNotificationStore = createBrowserNotificationStore(personalDatabase)
export async function browserRecords(): Promise<Record<string, unknown>> {
  const research = await researchTransaction('readonly', researchSnapshot)
  return { research, ...await browserPineStore.snapshot(), 'paper-trades': await paperStore.list() }
}

export async function restoreBrowserRecords(records: Record<string, unknown>) {
  await personalTransaction([...RESEARCH_STORES, ...PINE_STORES, PAPER_TRADES_STORE], 'readwrite', tx => {
    return restoreBrowserRecordsInTransaction(tx, records)
  })
}
export async function restoreBrowserRecordsInTransaction(tx: IDBTransaction, records: Record<string, unknown>) {
  if (records.research) {
    await restoreResearch(tx, records.research as ResearchState)
    tx.addEventListener('complete', () => window.dispatchEvent(new Event('opentrading:alerts-changed')), { once: true })
  }
  if (records['paper-trades']) await restorePaperRecords(tx, records['paper-trades'] as PaperRecord[])
  for (const [key, value] of Object.entries(records)) if (key.startsWith('pine-run:')) {
    await restorePineRun(tx, value as SavedPineRun)
  }
}
