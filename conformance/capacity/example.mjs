// Write a new, entirely synthetic folder for the offline reader. No credentials or network.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { digest, nativeProductivity } from '../../scripts/lib/full-capacity-acceptance.mjs'

const directory = process.argv[2]
if (!directory) throw new Error('supply a new directory for the example')
await mkdir(directory)
async function save(path, value) {
  const bytes = Buffer.from(JSON.stringify(value))
  await writeFile(join(directory, path), bytes, { flag: 'wx' })
  return { path, sha256: digest(bytes), bytes: bytes.length }
}

const at = (second) => new Date(second * 1000).toISOString()
const profile = { harness: 'example', model: 'synthetic', credentialSource: 'subscription' }
const contract = {
  experimentId: 'synthetic-example', mode: 'full-capacity', shapeDigest: 'example-shape',
  registeredAt: at(0), deadlineAt: at(30), maxCapacityAgeMs: 60000,
  resources: { maxConcurrent: 3, maxWallMs: 30000, maxPaidModelUsd: 0 },
  profile: { ...profile, models: [profile.model] },
  minProductiveOverlapMs: 10000, minRecursiveDepth: 2,
  frontiers: ['example'], runs: [{ runId: 'root', frontierId: 'example' }],
}
const ceiling = { state: 'known', value: 3, source: 'synthetic', observedAt: at(0) }
const { sha256: contractDigest } = await save('contract.json', contract)
await save('capacity.json', {
  scope: 'configured-maximum', shapeDigest: contract.shapeDigest, observedAt: at(0),
  constraints: { placement: ceiling, sandboxAccount: ceiling, modelSubscription: ceiling, runtime: ceiling },
})
const attempts = []
const samples = []
let parentNodeId = null
for (const nodeId of ['root', 'child', 'grandchild']) {
  const scope = { nativeScope: 'example', environmentId: nodeId }
  const id = { ...scope, runId: 'root', nodeId, executionId: nodeId, sessionId: nodeId }
  const session = { id: nodeId, latestExecutionId: nodeId, backendType: profile.harness, model: profile.model }
  const capture = (status, text) => ({
    ...scope, session: { ...session, status, ...(status === 'completed' ? { endedAt: at(25) } : {}) },
    messages: [{ role: 'assistant', parts: [{ type: 'text', text }] }],
  })
  for (const second of [2, 18]) {
    const sample = capture('running', second === 2 ? 'started' : 'started and progressed')
    samples.push({
      ...id, harness: profile.harness, model: profile.model, startedAt: at(second), completedAt: at(second + 1),
      complete: true, status: 'running', ...nativeProductivity(sample),
      nativeCapture: await save(`${nodeId}-${second}.json`, sample),
    })
  }
  attempts.push({
    ...id, parentNodeId, frontierId: 'example', profile, attemptId: nodeId, idempotencyKey: nodeId,
    auth: { mode: 'subscription', source: 'synthetic', paidApiFallbackDisabled: true },
    startedAt: at(1), terminal: { status: 'done', at: at(26) },
    output: await save(`${nodeId}-output.json`, { answer: nodeId }),
    nativeCapture: await save(`${nodeId}-end.json`, capture('completed', 'finished')),
  })
  parentNodeId = nodeId
}
await save('observation.json', { observedAt: at(28), contractDigest, enumerationComplete: true, attempts, samples })
