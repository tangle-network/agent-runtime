import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { canonicalAgentProfileDigest } from '@tangle-network/agent-interface'
import { redactProtectedValue, runProtectedCandidateGraph } from '@tangle-network/agent-runtime/candidate-execution'
import { contentAddress, createPrivateCasArtifactPort, FileSpawnJournal } from '@tangle-network/agent-runtime/kernel'

// The evaluator starts this process. Its stdout is the control channel to Pier, not a worker log.
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
const digest = (value) => `sha256:${createHash('sha256').update(value).digest('hex')}`
console.log = console.error
const input = createInterface({ input: process.stdin })
const pending = new Map()
let next = 0
let execution
let protectedValues = []

function request(message, signal) {
  return new Promise((resolve, reject) => {
    const id = next++
    const abort = () => {
      pending.delete(id)
      reject(signal.reason)
    }
    signal?.throwIfAborted()
    signal?.addEventListener('abort', abort, { once: true })
    pending.set(id, (result) => {
      signal?.removeEventListener('abort', abort)
      resolve(result)
    })
    send({ ...message, id })
  })
}

function redact(value) {
  return protectedValues.length ? redactProtectedValue(value, protectedValues).value : value
}

async function runCheck(command, outputs) {
  command.signal?.throwIfAborted()
  const result = await request({
    kind: 'check', command: command.command, args: command.args,
    timeoutMs: command.timeoutMs, env: command.env, outputs,
  }, command.signal)
  return {
    ...result,
    stdout: redact(result.stdout),
    stderr: redact(result.stderr),
    ...(result.outputSnapshot ? { outputSnapshot: { ...result.outputSnapshot, redact } } : {}),
  }
}

function protectedLeaf({ plan, leaf, graph, record }) {
  const node = plan.launch.graph.nodeId
  const selected = graph.nodes.find(({ id }) => id === node)
  const profileDigest = selected && canonicalAgentProfileDigest(selected.profile)
  const maxModelCalls = plan.limits.maxModelCalls
  const tokenLimit = plan.limits.maxInputTokens + plan.limits.maxOutputTokens
  let launched = false
  return (profile, spawn) => {
    if (!leaf || spawn?.route?.node !== node || spawn.continuity === 'resume' ||
        !profileDigest || canonicalAgentProfileDigest(profile) !== profileDigest) {
      throw new Error('Pier requires the single profile admitted in the protected graph plan')
    }
    const budget = spawn.budget
    if (maxModelCalls && (
      (budget.maxTokens !== undefined && budget.maxTokens < tokenLimit) ||
      (budget.maxIterations !== undefined && budget.maxIterations < maxModelCalls)
    )) {
      throw new Error('The graph leaf reservation cannot cover the frozen trial grant')
    }
    let running
    let result
    let reported
    let executionNode
    const executor = {
      runtime: 'cli',
      async execute(task, signal) {
        signal.throwIfAborted()
        if (launched || next !== 0 || typeof task !== 'string' ||
            Buffer.byteLength(task) !== leaf.instructionByteLength || digest(task) !== leaf.instructionDigest) {
          throw new Error('Pier requires one signed leaf launch with the exact task as the first process')
        }
        launched = true
        reported = {
          iterations: 1,
          tokens: { input: 0, output: 0 },
          usd: 0,
          ms: 0,
          ...(maxModelCalls ? { tokensKnown: false, usdKnown: false, iterationsKnown: false } : {}),
        }
        running = request({ kind: 'leaf', node, timeoutMs: budget.deadlineMs ?? plan.limits.timeoutMs })
        const observed = await running
        reported = { ...reported, ms: observed.elapsedMs }
        let out = null
        if (observed.exitCode === 0 && !observed.timedOut && !observed.stdoutTruncated) {
          try {
            const value = JSON.parse(observed.stdout)
            if (value && typeof value === 'object' && !Array.isArray(value)) out = redact(value)
          } catch {
            // The application output must be a complete JSON object to drive the graph.
          }
        }
        const capture = {
          node,
          assignmentId: spawn.assignmentId,
          execution: executionNode,
          profileDigest,
          profilePlanDigest: plan.profile.planDigest,
          instructionDigest: leaf.instructionDigest,
          exitCode: observed.exitCode,
          timedOut: observed.timedOut,
          elapsedMs: observed.elapsedMs,
          stdoutDigest: observed.stdoutDigest,
          stdoutTruncated: observed.stdoutTruncated,
          stderrDigest: observed.stderrDigest,
          output: out,
        }
        record(capture)
        result = {
          out,
          outRef: contentAddress(out),
          outputFormat: 'json',
          outcome: out === null
            ? { success: false, error: 'The signed Pier leaf did not return a successful JSON result' }
            : { success: true },
          spent: reported,
        }
        return result
      },
      async teardown() {
        // A reply is emitted only after Pier has closed the candidate UID processes.
        await running
        return { destroyed: true }
      },
      accounting() {
        if (!reported) return undefined
        return {
          kind: 'leaf',
          reported,
          // Hold the graph allocation against the entire permitted grant. The actual model
          // usage is unknown here and is settled once, independently, by the trial owner.
          reservation: maxModelCalls ? {
            iterations: maxModelCalls,
            tokens: { input: plan.limits.maxInputTokens, output: plan.limits.maxOutputTokens },
            usd: 0,
            ms: reported.ms,
          } : reported,
        }
      },
      resultArtifact() {
        if (!result) throw new Error('The signed Pier leaf has no terminal result')
        return result
      },
    }
    return {
      name: node,
      act: async () => { throw new Error('The signed Pier process owns this graph leaf') },
      executorSpec: {
        profile,
        harness: null,
        executorFactory(_spec, { node: worker }) {
          if (!worker || worker.parentId !== spawn.parentNodeId ||
              worker.identity?.profileDigest !== profileDigest) {
            throw new Error('Pier requires a Runtime assignment for the admitted graph profile')
          }
          const { rootId, parentId, nodeId, attemptId } = worker
          executionNode = { rootId, parentId, nodeId, attemptId }
          return executor
        },
      },
    }
  }
}

async function bindLeafEvidence(runDir, capture) {
  const { rootId, nodeId, parentId, attemptId } = capture.execution
  const journal = new FileSpawnJournal(join(runDir, 'spawn-journal.jsonl'))
  const events = await journal.loadTree(rootId)
  const started = events?.find((event) => event.kind === 'spawned' && event.id === nodeId &&
    event.attemptId === attemptId)
  const routed = events?.find((event) => event.kind === 'edge' && event.id === nodeId &&
    event.edge.kind === 'routes' && event.edge.to === capture.node)
  if (!started?.assignmentId || started.parent !== parentId ||
      started.identity?.profileDigest !== capture.profileDigest || !routed) {
    throw new Error('The signed Pier leaf has no matching Runtime route and execution record')
  }
  return {
    ...capture,
    execution: { ...capture.execution, assignmentId: started.assignmentId },
    route: { ...routed.edge, traversal: routed.traversal },
  }
}

async function launch({ plan, taskDigest, invocation, traceRunId, runDir, workspace, publicEnv, leaf }) {
  const invocationBytes = Buffer.from(invocation, 'base64')
  const { graph } = JSON.parse(invocationBytes)
  const artifactNamespace = createHash('sha256').update(traceRunId).digest('hex')
  let nativeEvidence
  const execution = await runProtectedCandidateGraph(
    {
      executionPlan: { value: { material: plan } },
      graphInvocation: invocationBytes,
      benchmark: { task: { digest: taskDigest } },
      resolvedModel: plan.model.resolved,
      trace: { runId: traceRunId },
      hardLimits: { timeoutMs: plan.limits.timeoutMs },
    },
    {
      runDir,
      checkArtifacts: createPrivateCasArtifactPort(join(runDir, 'artifacts'), artifactNamespace),
      checkProcess: { cwd: workspace, env: publicEnv, run: runCheck, runWithOutputs: runCheck },
      makeLeafAgent: protectedLeaf({ plan, leaf, graph, record: (value) => { nativeEvidence = value } }),
    },
  )
  const { result, record, ...identity } = execution
  send({
    kind: 'complete',
    graphExecution: {
      ...identity,
      record: Buffer.from(record).toString('base64'),
      delivered: result.result.kind !== 'no-winner',
      ...(nativeEvidence ? { nativeEvidence: await bindLeafEvidence(runDir, nativeEvidence) } : {}),
    },
  })
}

input.on('line', (line) => {
  const value = JSON.parse(line)
  if (execution === undefined) {
    protectedValues = value.protectedValues
    execution = launch(value).catch((error) => {
      console.error(redact(error instanceof Error ? error.message : String(error)))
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
