// No browser or personal documents. Use the same compiler, guards and provider as the chart.
import { runPineComputation } from '../src/modules/chartWorkspace/pineComputation.mjs'
import { PINE_ENGINE_VERSION } from '../src/modules/chartWorkspace/pineCompatibility.mjs'
import { createHash } from 'node:crypto'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
try {
  const value = await runPineComputation(payload, { hash, runtimeVersion: process.version })
  console.log(JSON.stringify({ ok:true, engine:PINE_ENGINE_VERSION, warnings:[], ...value }))
} catch (error) {
  console.log(JSON.stringify({ ok:false, message:error.message, line:error.lineNumber ?? error.line }))
  process.exitCode = 1
}
