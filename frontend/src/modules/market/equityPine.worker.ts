import { evaluateScreenScript, prepareScreenScript, type ScreenScript, type ScreenSnapshot } from './equityPine.mjs'

let script: ScreenScript
self.onmessage = async ({ data }: MessageEvent<{ script: ScreenScript } | { snapshot: ScreenSnapshot }>) => {
  try {
    if ('script' in data) {
      script = data.script
      await prepareScreenScript(script)
      self.postMessage({ ready: true })
    } else {
      self.postMessage({ values: await evaluateScreenScript(script, data.snapshot) })
    }
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
}
