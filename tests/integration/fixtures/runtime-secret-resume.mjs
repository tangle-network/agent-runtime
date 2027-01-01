import assert from 'node:assert/strict'
import {
  createTangleProvider,
  defaultTangleSandboxCapabilities,
} from '@tangle-network/agent-provider-tangle'
import { supervise } from '@tangle-network/agent-runtime/kernel'
import { Sandbox } from '@tangle-network/sandbox'
import './loopback-name.mjs'

const [baseUrl, publicUrl, runDir, mode, phase] = process.argv.slice(2)
const capabilities = defaultTangleSandboxCapabilities('opencode')
delete capabilities.nativeContinuation
delete capabilities.branching
capabilities.create.workspaceCheckpoint = false
const provider = createTangleProvider({
  capabilities,
  client: new Sandbox({
    apiKey: 'fixture-api-key',
    baseUrl,
    platformUrl: baseUrl,
    trustLocalCliAuth: false,
    directExec: false,
  }),
})
let failedAttempts = 0
const REFUSED = ['restart-refused', 'restart-new-key']
// The second coordinator of this mode does not have the key of the first one.
const keyId = mode === 'restart-new-key' ? phase : 'k'
// Long enough for the refused turn to have ended, and short beside the run's 15 s.
const RETRY_SOON = {
  initialBackoffMs: 200,
  maxBackoffMs: 400,
  unavailablePauseMs: 200,
  maxUnavailablePauseMs: 400,
}
console.error(JSON.stringify({ phase: 'restart-helper-ready' }))
const result = await supervise(
  {
    name: 'custody-resume',
    harness: 'opencode',
    model: { provider: 'openai', default: 'fixture-model' },
    tools: { agent_runtime_coordination_submit_result: true },
  },
  'Deliver the checked result after the coordinator restarts.',
  {
    runId: 'custody-resume',
    runDir,
    backend: { backend: 'provider', provider },
    budget: { maxIterations: 10, maxTokens: 10000, deadlineMs: 15000 },
    perWorker: { maxIterations: 1, maxTokens: 100 },
    deliverable: { check: (value) => value?.answer === 'custody-resume-delivered' },
    continuation: {
      maxBarren: 5,
      failures: 'verbatim',
      panel: 'off',
      bar: 'off',
      profile: {
        id: 'custody-resume',
        opening: 'The checked result is still due.',
        plan: 'Submit the checked result.',
        rules: 'Use the provided coordination tool.',
        headings: {
          failures: 'Failures',
          protected: 'Passing',
          changed: 'Changes',
          findings: 'Findings',
          bar: 'Bar',
          plan: 'Plan',
          rules: 'Rules',
        },
      },
    },
    ...(REFUSED.includes(mode) ? { driverRetry: RETRY_SOON } : {}),
    onDriverAttempt: async (record) => {
      if (record.error !== undefined) failedAttempts += 1
      console.error(
        JSON.stringify({ phase: 'restart-helper-attempt', failed: record.error !== undefined }),
      )
      if (phase === 'first') {
        if (record.error !== undefined)
          console.error(
            String(record.error)
              .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]')
              .slice(0, 600),
          )
        assert.equal(record.error === undefined, true)
        await fetch(`${baseUrl}/fixture/hold-after-commit`)
      }
    },
    coordination: {
      // Signed, the bearer of the first coordinator is good in the second one until it runs out.
      authentication:
        mode === 'restart'
          ? true
          : {
              signingKeys: { activeKeyId: keyId, keys: { [keyId]: keyId[0].repeat(48) } },
              ...(mode === 'restart-refused' && phase === 'first' ? { ttlMs: 3000 } : {}),
            },
      publicUrl: async ({ port }) => {
        await fetch(`${baseUrl}/fixture/coordination`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ upstream: `http://127.0.0.1:${port}/coordination` }),
        })
        return publicUrl
      },
    },
  },
)
console.log(
  JSON.stringify({
    resumed: result.kind === 'winner',
    resultKind: result.kind,
    resultReason: result.reason,
    failedAttempts,
    failure: `${result.reason}: ${result.error?.message}`,
  }),
)
