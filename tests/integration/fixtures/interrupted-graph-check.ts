import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runGraph } from '../../../src/runtime/supervise/graph'
import { loadGraphFile } from '../../../src/runtime/supervise/graph-file'
import { graphFromStored } from '../../../src/runtime/supervise/graph-registry'
import { createFileRunContext } from '../../../src/runtime/supervise/run-context'
import { createExecutor } from '../../../src/runtime/supervise/runtime'

const [directory, phase] = process.argv.slice(2)
if (!directory) throw new Error('expected a run directory')
const backend = {
  backend: 'bridge',
  bridgeUrl: 'http://127.0.0.1:1',
  bridgeBearer: '',
  cwd: join(directory, 'work'),
} as const
if (phase === 'start') await writeFile(join(directory, 'work', 'first-pid'), String(process.pid))
const { graph } = await loadGraphFile(join(directory, 'checks.yaml'))
const runDir = join(directory, 'run')
const { journal } = createFileRunContext(runDir)
if (phase === 'after-binding' || phase === 'resume-after-binding' || phase === 'after-failure') {
  // Crash only after the real file journal acknowledges the child binding.
  const append = journal.appendEvent.bind(journal)
  journal.appendEvent = async (root, event) => {
    await append(root, event)
    if (
      event.kind === 'execution-bound' &&
      (event.binding.status === 'known'
        ? event.binding.descriptor.kind === 'graph-check'
        : phase === 'after-failure' && event.binding.reason === 'executor-failed-before-receipt')
    )
      process.kill(process.pid, 'SIGKILL')
  }
}
const { result } = await runGraph(graphFromStored(graph), {
  backend,
  recoverExecutor: createExecutor(backend),
  runDir,
  journal,
  runId: 'interrupted-check',
  resume: phase === 'resume' || phase === 'resume-after-binding',
})
if (result.kind !== 'winner') throw new Error(JSON.stringify(result))
