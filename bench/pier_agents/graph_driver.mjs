import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { runProtectedCandidateGraph } from '@tangle-network/agent-runtime/candidate-execution'
import { createPrivateCasArtifactPort } from '@tangle-network/agent-runtime/kernel'

// The evaluator starts this process. Its stdout is the control channel to Pier, not a worker log.
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
console.log = console.error
const input = createInterface({ input: process.stdin })
const pending = new Map()
let next = 0
let run

async function launch({ plan, taskDigest, invocation, traceRunId, runDir, workspace, publicEnv }) {
  const artifactNamespace = createHash('sha256').update(traceRunId).digest('hex')
  const execution = await runProtectedCandidateGraph(
    {
      executionPlan: { value: { material: plan } },
      graphInvocation: Buffer.from(invocation, 'base64'),
      benchmark: { task: { digest: taskDigest } },
      resolvedModel: plan.model.resolved,
      trace: { runId: traceRunId },
      hardLimits: { timeoutMs: plan.limits.timeoutMs },
    },
    {
      runDir,
      checkArtifacts: createPrivateCasArtifactPort(join(runDir, 'artifacts'), artifactNamespace),
      checkProcess: {
        cwd: workspace,
        env: publicEnv,
        run: (command) => new Promise((resolve, reject) => {
          const id = next++
          const abort = () => {
            pending.delete(id)
            reject(command.signal.reason)
          }
          command.signal?.throwIfAborted()
          command.signal?.addEventListener('abort', abort, { once: true })
          pending.set(id, (result) => {
            command.signal?.removeEventListener('abort', abort)
            resolve(result)
          })
          send({
            kind: 'check', id, command: command.command, args: command.args,
            timeoutMs: command.timeoutMs, env: command.env,
          })
        }),
      },
      makeLeafAgent() {
        throw new Error('This protected Pier trial does not admit native model calls')
      },
    },
  )
  const { result, record, ...identity } = execution
  send({
    kind: 'complete',
    graphExecution: {
      ...identity,
      record: Buffer.from(record).toString('base64'),
      delivered: result.result.kind !== 'no-winner',
    },
  })
}

input.on('line', (line) => {
  const value = JSON.parse(line)
  if (run === undefined) {
    run = launch(value).catch((error) => {
      console.error(error)
      process.exitCode = 1
      input.close()
      process.stdin.destroy()
    })
    return
  }
  const resolve = pending.get(value.id)
  if (resolve) {
    pending.delete(value.id)
    resolve(value)
  }
})
