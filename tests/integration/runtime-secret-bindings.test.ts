import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'

const execute = promisify(execFile)
let directory: string
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'runtime-secret-boundary-'))
  await execute('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost.localdomain',
    '-addext',
    'subjectAltName=DNS:localhost.localdomain,DNS:localhost.localdomain.',
    '-keyout',
    join(directory, 'key.pem'),
    '-out',
    join(directory, 'cert.pem'),
  ])
})
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
})
// A fixture still running when its test ends, a timed-out one included, is stopped here.
const fixtures = new Set<AbortController>()
afterEach(() => {
  for (const fixture of fixtures) fixture.abort()
  fixtures.clear()
})

/** Real SDK and Runtime exports in a fresh process trust only this fixture's local TLS certificate. */
async function run(mode: string) {
  const certificate = join(directory, 'cert.pem')
  const fixture = new AbortController()
  fixtures.add(fixture)
  // The fixture's exit is the event. A 19 s kill stood in for it and ended a restart fixture that
  // was still running at 19 s on a loaded gate host (11-20, load 67); the test's own timeout now
  // bounds a hang.
  const { stdout, stderr } = await execute(
    process.execPath,
    [
      '--dns-result-order=ipv4first',
      fileURLToPath(
        new URL(
          `./fixtures/${mode === 'selectors' ? 'runtime-binding-forwarding' : 'runtime-secret-bindings'}.mjs`,
          import.meta.url,
        ),
      ),
      mode,
      certificate,
      join(directory, 'key.pem'),
    ],
    {
      signal: fixture.signal,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: tmpdir(),
        NODE_EXTRA_CA_CERTS: certificate,
      },
    },
  )
  fixtures.delete(fixture)
  expect(stderr.includes('TimeoutOverflowWarning')).toBe(false)
  const result = JSON.parse(stdout.trim().split('\n').at(-1)!)
  if (result.resultKind === 'no-winner' || result.rejected)
    console.error(mode, result.failureText, result.protocolFailures)
  return result
}

it('passes direct and authored host declarations through the public Sandbox adapter and Tangle provider', async () => {
  expect(await run('selectors')).toEqual({
    selectorsPreserved: true,
    canonicalDeclarationPreserved: true,
    fullSchemaPreserved: true,
    legacyDeliveryPreserved: true,
    candidateRoundTripPreserved: true,
  })
})
it('stores coordination outside create.env, authenticates MCP over TLS, and revokes at settlement', async () => {
  expect(await run('bound')).toMatchObject({
    resultKind: 'winner',
    settled: true,
    mcpAccepted: true,
    mcpRefusedWrongBearer: true,
    noRawCreate: true,
    namesValid: true,
    issuerPolicyPreserved: true,
    unrelatedDeclarationPreserved: true,
    legacyCoordinationEnvNormalized: true,
    creates: 1,
    stored: 0,
    deleteCalls: 1,
    secretPosts: 1,
  })
})
it('confirms absent custody after a refused store create through real metadata discovery', async () => {
  expect(await run('create-refused')).toMatchObject({
    resultKind: 'no-winner',
    resultReason: 'driver-failed',
    rejected: true,
    creates: 0,
    stored: 0,
    deleteCalls: 0,
    metadataGets: 1,
    secretPosts: 1,
  })
})
it('preserves unrelated caller env names sharing the coordination prefix', async () => {
  expect(await run('prefix-env')).toMatchObject({
    resultKind: 'winner',
    settled: true,
    mcpAccepted: true,
    noRawCreate: true,
    prefixEnvPreserved: true,
    stored: 0,
  })
})
it('preserves unknown custody when persistence has no acknowledged receipt', async () => {
  expect(await run('uncertain-create')).toMatchObject({
    resultKind: 'no-winner',
    resultReason: 'driver-failed',
    rejected: true,
    creates: 0,
    stored: 1,
    deleteCalls: 0,
    metadataGets: 2,
  })
})
it('starts the lead on its next attempt when the answer to its first bearer was lost', async () => {
  expect(await run('create-unanswered')).toMatchObject({
    resultKind: 'winner',
    settled: true,
    mcpAccepted: true,
    creates: 1,
    updates: 1,
    // One bearer in all: the second attempt offers the one that the store may already have.
    distinctStoredRenewals: 1,
    stored: 0,
  })
})
it('refuses stale takeover without acquiring cleanup authority over the prior revision', async () => {
  expect(await run('rekey-conflict')).toMatchObject({
    resultKind: 'no-winner',
    resultReason: 'driver-failed',
    rejected: true,
    creates: 0,
    stored: 1,
    updates: 0,
    deleteCalls: 0,
    metadataGets: 3,
  })
})
it('preserves a newer holder when conditional cleanup detects a changed revision', async () => {
  expect(await run('delete-conflict')).toMatchObject({
    resultKind: 'winner',
    settled: true,
    mcpAccepted: true,
    noRawCreate: true,
    secretsLeft: [{ detail: expect.stringContaining('revision changed') }],
    stored: 1,
    deleteCalls: 1,
  })
})
it('leaves conflicting raw-consent issuer rows untouched without claiming cleanup ownership', async () => {
  for (const mode of ['raw-policy-conflict', 'raw-policy-absent'])
    expect(await run(mode)).toMatchObject({
      resultKind: 'no-winner',
      resultReason: 'driver-failed',
      rejected: true,
      foreignRawRowPreserved: true,
      unownedCleanupDebtReported: true,
      creates: 0,
      updates: 0,
      stored: 1,
      deleteCalls: 0,
      secretPosts: 1,
      protocolFailures: [],
    })
})
it('keeps the answer of a finished run and names the secret that its store did not delete', async () => {
  const left = (detail: string) => ({
    resultKind: 'winner',
    settled: true,
    mcpAccepted: true,
    noRawCreate: true,
    secretsLeft: [
      {
        name: expect.stringMatching(/^AGENT_RUNTIME_COORDINATION_TOKEN_[A-F0-9]{24}$/),
        detail: expect.stringContaining(detail),
      },
    ],
    resultNamesNoValue: true,
    stored: 1,
  })
  // A refusal is final; a store that restarts is asked again for a short while.
  expect(await run('delete-refused')).toMatchObject({
    ...left('fixture refuses revocation'),
    deleteCalls: 1,
  })
  const unavailable = await run('delete-unavailable')
  expect(unavailable).toMatchObject(left('fixture store restarts'))
  expect(unavailable.deleteCalls).toBeGreaterThan(1)
})
it('uses the SDK isolated preparation transport for loopback coordination without create-time secrets', async () => {
  expect(await run('fallback')).toMatchObject({
    resultKind: 'winner',
    settled: true,
    mcpAccepted: true,
    mcpRefusedWrongBearer: true,
    noRawCreate: true,
    secretPosts: 0,
    prepared: true,
    publicSessionSafe: true,
    privateTurns: 1,
  })
})
it('preserves prior local harness and HTTP host delivery without unsupported custody claims', async () => {
  for (const mode of ['local-claude', 'local-pi', 'trailing-dot'])
    expect(await run(mode)).toMatchObject({
      resultKind: 'winner',
      settled: true,
      mcpAccepted: true,
      mcpRefusedWrongBearer: true,
      legacyOwnedReferencePreserved: true,
      legacyDeliveryPreserved: true,
      creates: 1,
      secretPosts: 0,
      privateTurns: 0,
      noRawCreate: false,
    })
})
it('keeps the existing remote HTTP coordinator refusal before allocation', async () => {
  expect(await run('http-remote')).toMatchObject({
    rejected: true,
    failureText: 'remote coordination publicUrl must use HTTPS',
    creates: 0,
    secretPosts: 0,
  })
})

it('honors explicit finite authentication TTL when the root budget has no deadline', async () => {
  expect(await run('explicit-ttl')).toMatchObject({
    settled: true,
    mcpAccepted: true,
    noRawCreate: true,
    stored: 0,
    deleteCalls: 1,
    secretPosts: 1,
  })
})
it('automatically bounds and protects existing deadline-free provider callers', async () => {
  expect(await run('unbounded')).toMatchObject({
    settled: true,
    mcpAccepted: true,
    noRawCreate: true,
    creates: 1,
    stored: 0,
    secretPosts: 1,
  })
})
it('protects a long finite lease without clamped timers or spurious hot rekey', async () => {
  expect(await run('long-ttl')).toMatchObject({
    settled: true,
    mcpAccepted: true,
    noRawCreate: true,
    updates: 0,
    stored: 0,
    secretPosts: 1,
  })
})
it('isolates sequential default caller credentials even when callers reuse a run label', async () => {
  expect(await run('namespace')).toMatchObject({
    settled: true,
    mcpAccepted: true,
    noRawCreate: true,
    creates: 2,
    distinctCredentialNames: 2,
    stored: 0,
    deleteCalls: 2,
    secretPosts: 2,
  })
})

it('keeps the replaced bearer valid after an acknowledged rekey, so a holder that never switched keeps its tools', async () => {
  expect(await run('renewal')).toMatchObject({
    settled: true,
    mcpAccepted: true,
    noRawCreate: true,
    handoverOverlap: true,
    unrelatedDeclarationPreserved: true,
    issuerPolicyPreserved: true,
    rootLifetimeOutlivesLease: true,
    priorListsToolsAfterRenewal: true,
    stored: 0,
    deleteCalls: 1,
    updates: 1,
  })
})
it('stops the manager with the cause when its holder presents a signed bearer past its lease', async () => {
  expect(await run('stale-holder')).toMatchObject({
    settled: false,
    mcpAccepted: false,
    priorListsToolsAfterRenewal: true,
    expiredHolderStopsManager: true,
    stopReason: 'coordination credential expired in its holder: no renewal reached it',
    deleteCalls: 1,
  })
})
it('retries an unacknowledged renewal with the same token, while the old and the stored token both work', async () => {
  // zro-game-20261104a and zro-matmul-machine-20261104a died at 6 h on the first failed renewal.
  expect(await run('renewal-unacknowledged')).toMatchObject({
    settled: true,
    mcpAccepted: true,
    committedAccepted: true,
    priorListsToolsAfterRenewal: true,
    renewalMisses: 1,
    distinctStoredRenewals: 2,
    updates: 1,
    stored: 0,
    deleteCalls: 1,
  })
})
it('keeps a run through a renewal that lands after the lease: the expired bearer is refused, not fatal', async () => {
  expect(await run('renewal-past-lease')).toMatchObject({
    settled: true,
    mcpAccepted: true,
    committedAccepted: true,
    expiredRefusedWhileRetrying: true,
    stored: 0,
  })
})
it('ends the manager with the refusal once its bearer ran out and its holder refused a new one', async () => {
  expect(await run('renewal-refused')).toMatchObject({
    settled: false,
    mcpAccepted: false,
    priorListsToolsAfterRenewal: true,
    expiredHolderStopsManager: true,
    stopReason: expect.stringMatching(
      /^coordination credential ran out and its holder refused a new one: .*its grant lapsed/,
    ),
    updates: 0,
    deleteCalls: 1,
  })
})
it('starts the next turn of a file-output lead on the bearer its box holds while none newer is acknowledged', async () => {
  expect(await run('file-turns')).toMatchObject({
    resultKind: 'winner',
    settled: true,
    fileTurns: 2,
    mcpAccepted: true,
    updates: 0,
  })
})
it('rebinds an existing quiescent host secret through acknowledged update before dispatch', async () => {
  expect(await run('quiescent-rebind')).toMatchObject({
    settled: true,
    mcpAccepted: true,
    noRawCreate: true,
    creates: 1,
    stored: 0,
    deleteCalls: 1,
    updates: 1,
  })
})
it('resumes a committed retained run in a new process and rekeys before its next dispatch', async () => {
  expect(await run('restart')).toMatchObject({
    resumed: true,
    priorProcessKilledAfterCommit: true,
    rekeyBeforeResumedDispatch: true,
    issuerPolicyPreserved: true,
    originalRootAuthorityReplayed: true,
    creates: 1,
    nativeTurns: 2,
    updates: 1,
    stored: 0,
    noRawCreate: true,
  })
})
it.each([
  { bearer: 'ran out', mode: 'restart-refused' },
  { bearer: 'has an unknown key', mode: 'restart-new-key' },
])(
  'fails the attempt when the bearer that the box holds after a restart $bearer',
  async ({ mode }) => {
    expect(await run(mode)).toMatchObject({
      resumed: true,
      priorProcessKilledAfterCommit: true,
      renewalMissed: true,
      earlierRefused: true,
      // That turn has no tools, so it is cancelled while it still runs, and it counts as none. The
      // next one starts on an installed bearer.
      turnCancelled: true,
      failedAttempts: 1,
      earlierAccepted: false,
      creates: 1,
      nativeTurns: 3,
      stored: 0,
    })
  },
)
it('resumes a lead whose box did not acknowledge the new bearer: the one it holds still works', async () => {
  expect(await run('restart-unacknowledged')).toMatchObject({
    resumed: true,
    priorProcessKilledAfterCommit: true,
    renewalMissed: true,
    earlierAccepted: true,
    issuerPolicyPreserved: true,
    creates: 1,
    nativeTurns: 2,
    stored: 0,
  })
})
