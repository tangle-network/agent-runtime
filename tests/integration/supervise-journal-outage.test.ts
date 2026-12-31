import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { compileFixture } from '../helpers/compile-fixture'

const roots: string[] = []
const execute = promisify(execFile)
const fixture = fileURLToPath(
  new URL('../../scripts/fixtures/journal-outage-consumer.mjs', import.meta.url),
)

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe.skipIf(process.platform !== 'linux')(
  'durable storage outage across controller processes',
  () => {
    let modules: Awaited<ReturnType<typeof compileFixture>>
    beforeAll(async () => {
      modules = await compileFixture('tests/integration/fixtures/journal-outage-runtime.ts')
    })
    afterAll(() => modules?.dispose())

    /** One storage fault in a real controller, then a second controller that resumes the run. */
    const outage = async (fault: string, late?: string) => {
      const directory = await mkdtemp(join(tmpdir(), 'journal-outage-consumer-'))
      try {
        const entry = pathToFileURL(modules.path).href
        await execute(process.execPath, [fixture, fault, directory], {
          env: {
            ...process.env,
            RUNTIME_KERNEL_MODULE: entry,
            RUNTIME_DURABLE_MODULE: entry,
            ...(late === undefined ? {} : { RUNTIME_OUTAGE_LATE: late }),
          },
          timeout: 120_000,
        })
      } catch (cause) {
        const failure = cause as Error & {
          code?: unknown
          signal?: unknown
          killed?: boolean
          stdout?: string
          stderr?: string
        }
        const records = await Promise.all(
          ['receipt.json', 'interrupt.log', 'resume.log'].map(async (name) => {
            const text = await readFile(join(directory, name), 'utf8').catch(() => 'unavailable')
            return `${name}: ${text.slice(-16_384)}`
          }),
        )
        throw new Error(
          `storage-limit ${fault} ${late ?? ''} failed; retained ${directory}\n${JSON.stringify({ code: failure.code, signal: failure.signal, killed: failure.killed })}\nstdout: ${failure.stdout?.slice(-16_384) ?? ''}\nstderr: ${failure.stderr?.slice(-16_384) ?? ''}\n${records.join('\n')}`,
          { cause },
        )
      }
      const receipt = JSON.parse(await readFile(join(directory, 'receipt.json'), 'utf8'))
      return { directory, receipt }
    }
    const recovered = {
      passed: true,
      fault: { code: 'EFBIG' },
      first: { status: 'interrupted', resultExists: false },
      second: { status: 'settled', resultExists: true },
      finalCreates: 1,
      finalStarts: 1,
      finalNativeAlive: false,
      nativeResult: { answer: 42 },
      originalIdentityAndDeadlinePreserved: true,
      committedPrefixPreserved: true,
    }

    it.each(['dispatch', 'partial', 'result', 'root-dispatch', 'root-result'])(
      'preserves the exact native child across a real process storage limit at %s',
      async (fault) => {
        const { directory, receipt } = await outage(fault)
        expect(receipt, `retained ${directory}`).toMatchObject(recovered)
        roots.push(directory)
      },
      150_000,
    )

    // The worker's provider kept working while no controller ran, and a deadline passed before the
    // run was resumed. The first storage fault loses the reply to the dispatch, the second loses
    // the write of the finished result.
    it.concurrent.each([
      ['dispatch', 'finished-before'],
      ['dispatch', 'finished-after'],
      ['dispatch', 'time-box'],
      ['result', 'finished-before'],
      ['root-result', 'finished-before'],
    ])(
      'reads a finished result back once after its deadline (%s, %s)',
      async (fault, late) => {
        const { directory, receipt } = await outage(fault, late)
        expect(receipt, `retained ${directory}`).toMatchObject({
          ...recovered,
          // The run's deadline had stopped its root, whose check accepts what the worker finished.
          ...(late === 'time-box'
            ? {}
            : {
                second: {
                  ...recovered.second,
                  kind: 'winner',
                  resultAfterDeadline: receipt.deadlineAt,
                },
              }),
        })
        roots.push(directory)
      },
      150_000,
    )

    it.concurrent.each([
      ['dispatch', 'running'],
      ['result', 'unreadable'],
      ['result', 'cancelled'],
      ['root-dispatch', 'root-turn'],
      ['root-result', 'watched'],
      ['root-result', 'silent'],
    ])(
      'stops at the deadline without a new turn when no result can be read (%s, %s)',
      async (fault, late) => {
        const { directory, receipt } = await outage(fault, late)
        expect(receipt, `retained ${directory}`).toMatchObject({
          passed: true,
          second: { status: 'settled', kind: 'no-winner' },
          finalCreates: 1,
          finalStarts: 1,
        })
        // This read may take 30 s and never answers. A cancel during it ends the run at once.
        if (late === 'cancelled')
          expect(receipt.second.settledAfterCancelMs, directory).toBeLessThan(20_000)
        roots.push(directory)
      },
      150_000,
    )

    it.concurrent(
      'asks for a finished result when a worker told at its time box stays silent',
      async () => {
        const { directory, receipt } = await outage('dispatch', 'check-in')
        expect(receipt, `retained ${directory}`).toMatchObject({
          passed: true,
          second: { status: 'settled' },
          finalCreates: 1,
          finalStarts: 1,
        })
        roots.push(directory)
      },
      150_000,
    )
  },
)
