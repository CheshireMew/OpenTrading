import { defineAsyncComponent, h, type Component } from 'vue'

export function lazyView<T extends Component>(loader: () => Promise<{ default: T }>) {
  return defineAsyncComponent<T>({
    loader,
    onError(_error, retry, fail, attempts) {
      if (attempts === 1) setTimeout(retry, 400)
      else fail()
    },
    errorComponent: {
      inheritAttrs: false,
      render: () => h('button', { type: 'button', onClick: () => location.reload() },
        document.documentElement.lang.startsWith('zh') ? '组件加载失败，重新加载页面' : 'Component unavailable. Reload page'),
    },
  })
}
