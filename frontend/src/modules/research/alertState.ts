export function parseAlertState(value: unknown) {
  try { return JSON.parse(String(value ?? '{}')) }
  catch { return {} }
}
