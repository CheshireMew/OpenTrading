import { onScopeDispose, type Ref } from 'vue'

type RankRequest<T> = {
  chainId: Ref<string>
  loading: Ref<boolean>
  errorKey: Ref<string>
  fetch: (chain: string) => Promise<T>
  apply: (result: T, chain: string) => void
  failure: (cause: unknown) => string
}

// Each board owns its request. Chain equality alone cannot distinguish A → B → A.
export function useRankRequest<T>({ chainId, loading, errorKey, fetch, apply, failure }: RankRequest<T>) {
  let active: { chain: string; task: Promise<void> } | undefined
  let disposed = false
  onScopeDispose(() => { disposed = true; active = undefined; loading.value = false })

  return () => {
    if (disposed) return Promise.resolve()
    const chain = chainId.value
    if (active?.chain === chain) return active.task
    const request = { chain, task: Promise.resolve() }
    active = request
    const current = () => active === request && chainId.value === chain
    request.task = (async () => {
      loading.value = true
      errorKey.value = ''
      try {
        const result = await fetch(chain)
        if (current()) apply(result, chain)
      } catch (cause) {
        if (current()) errorKey.value = failure(cause)
      } finally {
        if (active === request) {
          active = undefined
          loading.value = false
        }
      }
    })()
    return request.task
  }
}
