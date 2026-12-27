import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import readline from 'node:readline'
import {inputBudget} from '../src/modules/chartWorkspace/pineInput.mjs'
import { runPineComputation } from '../src/modules/chartWorkspace/pineComputation.mjs'

const folder = process.argv[2]
const reportOnly = process.argv.includes('--report')
let pipedInput
if (process.argv.includes('--managed')) {
  const bytes = []
  for await (const chunk of process.stdin) bytes.push(chunk)
  const input = Buffer.concat(bytes)
  if (input[0] !== 49 || (!reportOnly && input.length !== 1)) process.exit(2)
  if (reportOnly) pipedInput = JSON.parse(input.subarray(1).toString('utf8'))
}
const write = (name, value) => {
  if (reportOnly && ['metadata.json', 'series.json','libraries.json'].includes(name)) return
  const target = path.join(folder, name)
  fs.writeFileSync(target + '.tmp', JSON.stringify(value))
  fs.renameSync(target + '.tmp', target)
}
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
try {
  const input = pipedInput ?? JSON.parse(fs.readFileSync(path.join(folder, 'input.json'), 'utf8'))
  if (input.series_file) input.series = JSON.parse(fs.readFileSync(path.join(folder, 'series.json'), 'utf8'))
  if (input.bars_file) {
    const budget = inputBudget(input.input_budget), bars = []
    const lines = readline.createInterface({input:fs.createReadStream(path.join(folder, 'bars.ndjson')),crlfDelay:Infinity})
    for await (const line of lines) {
      if (!line) continue
      const bar=JSON.parse(line); budget.add([bar],Buffer.byteLength(line)+1); bars.push(bar)
    }
    input.bars=bars
  }
  const result = await runPineComputation(input, { write, hash, runtimeVersion: process.version, reportOnly, captureOrders: true })
  if (input.prepareOnly) process.exit(0)
  const { summary, provenance } = result
  if (reportOnly) {
    const emit = async frame => {
      if (!process.stdout.write('OPENTRADING_REPORT\t' + JSON.stringify(frame) + '\n')) {
        await new Promise(resolve => process.stdout.once('drain', resolve))
      }
    }
    for (const kind of ['equity', 'trades', 'open_trades', 'orders', 'fills', 'warnings']) {
      for (let offset = 0; offset < result[kind].length; offset += 1024) {
        await emit({kind, items:result[kind].slice(offset, offset + 1024)})
      }
    }
    await emit({kind:'summary', summary, provenance:{...result.provenance, recording:'report'}})
  } else write('result.json', result)
} catch (error) {
  write('error.json',{error:error.message,stack:error.stack})
  process.exitCode = 1
}
