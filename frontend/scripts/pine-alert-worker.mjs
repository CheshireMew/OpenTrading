// One bounded computation, managed by the existing Windows worker owner.
import {runTechnicalComputation} from '../src/modules/chartWorkspace/technicalComputation.mjs'
const bytes=[]
for await(const chunk of process.stdin)bytes.push(chunk)
try{
  let input=Buffer.concat(bytes)
  if(process.argv.includes('--managed')){if(input[0]!==49)throw Error('Missing worker owner');input=input.subarray(1)}
  const frame=await runTechnicalComputation(JSON.parse(input.toString('utf8')),{hash:async()=>''})
  process.stdout.write('OPENTRADING_ALERT\t'+JSON.stringify(frame)+'\n')
}catch(error){process.stdout.write('OPENTRADING_ALERT\t'+JSON.stringify({error:error.message})+'\n');process.exitCode=1}
