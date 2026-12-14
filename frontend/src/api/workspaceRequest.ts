import { ApiRequestError } from './request'

export const BASE = '/api/v1/chart-workspace'

function waitForRetry(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, ms)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export async function request<T>(path:string, init:RequestInit = {}, timeoutMs = 30_000, retryHistory = false):Promise<T> {
  const controller = new AbortController()
  const stop = () => controller.abort(init.signal?.reason)
  if (init.signal?.aborted) stop(); else init.signal?.addEventListener('abort', stop, { once:true })
  const timer = setTimeout(() => controller.abort(new Error(`timeout of ${timeoutMs}ms exceeded`)), timeoutMs)
  try {
    const read = () => fetch(BASE + path, { ...init, signal:controller.signal, headers:{'Content-Type':'application/json', ...init.headers} })
    let response = await read()
    // The reverse proxy can return an HTML 429 before the API sees a request.
    // Retry just the interrupted history page within the original deadline.
    if (retryHistory && (init.method ?? 'GET') === 'GET') {
      for (let attempt = 0; response.status === 429; attempt++) {
        await response.body?.cancel()
        const retry = response.headers.get('Retry-After')
        const delay = retry == null ? NaN : /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()
        if (attempt >= 3 || delay > 10_000)
          throw new ApiRequestError('行情请求过于频繁，请稍后重试（HTTP 429）', { status: 429 })
        await waitForRetry(Math.max(500 * 2 ** attempt, delay || 0), controller.signal)
        response = await read()
      }
    }
    const body = await response.text()
    let payload: any
    try { payload = body ? JSON.parse(body) : null } catch {
      throw new ApiRequestError('Invalid server response', { status: response.ok ? 502 : response.status })
    }
    if (!response.ok) throw new ApiRequestError(typeof payload?.detail === 'string' ? payload.detail : 'Request failed', {
      status: response.status, payload: typeof payload?.detail === 'string' ? { detail: payload.detail } : null,
    })
    if (response.status === 204) return undefined as T
    if (payload === null) throw new ApiRequestError('Empty server response', { status: 502 })
    return payload as T
  } catch (cause) {
    if (controller.signal.aborted) throw controller.signal.reason ?? cause
    throw cause
  } finally { clearTimeout(timer); init.signal?.removeEventListener('abort', stop) }
}
