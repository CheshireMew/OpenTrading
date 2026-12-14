type Cursor = {through: number; seed_start?: number; last_triggered: number | null; checkpoint?: unknown}
export function advanceTechnical<T extends {time: number}>(
  symbols: Record<string, Cursor>, symbol: string,
  result: {through: number; alerts: T[]; spec: {seed_start?: number}; checkpoint?: unknown},
  options: {through: number; cooldownMinutes: number; once: boolean; triggeredAt: number; evaluatedAt: number}
): {events: T[]; cursor: Cursor; latest: number | null; evaluated: number; enabled: boolean} | undefined
