import { execFileSync, spawn } from 'node:child_process'
import { access, chmod, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { captureMaterializedWorkspace } from '../../src/candidate-execution/artifacts'
import {
  assertDeclaredCheck,
  checkProgramDigest,
  type DeclaredCheck,
  type DeclaredCheckPlacement,
  declaredCheckDeliverable,
  declaredCheckDigest,
  declaredCheckJudge,
  readDeclaredCheck,
} from '../../src/runtime/declared-check'
import { type IsolatedCheckBox, runIsolatedCheck } from '../../src/runtime/isolated-checker'
import { CheckUnavailableError } from '../../src/runtime/supervise/completion-gate'

/**
 * A Sandbox client whose boxes are local directories. It runs the real `runIsolatedCheck` box
 * path: fresh-box receipt, egress read-back, verified upload, exact spawn, delete. Each create is
 * recorded so a test can read the egress policy the check asked for.
 */
function localBoxes(root: string) {
  const created: Array<{
    egressPolicy: unknown
    environment: unknown
    agent: unknown
    ephemeral: unknown
  }> = []
  const transfers: string[] = []
  let boxes = 0
  const client = {
    getIdentity: async () => ({ customerId: 'cust_check' }),
    createIsolated: async (options: {
      egressPolicy?: unknown
      environment?: unknown
      agent?: unknown
      ephemeral?: unknown
      resources?: { memoryMB?: number }
    }) => {
      created.push({
        egressPolicy: options.egressPolicy,
        environment: options.environment,
        agent: options.agent,
        ephemeral: options.ephemeral,
      })
      boxes += 1
      const dir = join(root, `box-${boxes}`)
      await mkdir(dir, { recursive: true })
      return {
        id: `box-${boxes}`,
        resources: { memoryMB: options.resources?.memoryMB },
        createReceipt: () => ({
          outcome: 'created',
          ownerContext: 'isolated',
          injectedSecrets: [],
        }),
        egress: { get: async () => ({ policy: options.egressPolicy }) },
        fs: {
          uploadDir: async (local: string, remote: string) => {
            transfers.push('archive')
            await cp(local, join(dir, remote), { recursive: true })
          },
          upload: async (local: string, remote: string, options: { permissions: number }) => {
            transfers.push(remote)
            const path = join(dir, remote)
            await mkdir(dirname(path), { recursive: true })
            await cp(local, path)
            await chmod(path, options.permissions)
          },
        },
        process: {
          spawnExact: async (
            executable: string,
            args: string[],
            opts: { cwd: string; env: Record<string, string> },
          ) => {
            const child = spawn(executable, args, {
              cwd: join(dir, opts.cwd),
              env: { ...opts.env, PATH: process.env.PATH ?? '' },
            })
            const exit = new Promise<number>((resolve) =>
              child.on('close', (code) => resolve(code ?? 1)),
            )
            const text = async function* (stream: NodeJS.ReadableStream) {
              for await (const chunk of stream) yield String(chunk)
            }
            return {
              async *logs() {
                for await (const data of text(child.stdout)) yield { type: 'stdout', data }
                for await (const data of text(child.stderr)) yield { type: 'stderr', data }
              },
              stdout: () => text(child.stdout),
              stderr: () => text(child.stderr),
              wait: () => exit,
              status: async () => ({ exitSignal: undefined }),
              kill: async () => {
                child.kill('SIGKILL')
              },
            }
          },
        },
        delete: async () => {
          await rm(dir, { recursive: true, force: true })
        },
      }
    },
  } as unknown as IsolatedCheckBox['client']
  return { client, created, transfers }
}

/** The program: items `answer` and `sealed-case`; it prints one JudgeScore on its last line. */
const PROGRAM = `
import { readFileSync } from 'node:fs'
const result = process.env.CHECK_RESULT ? JSON.parse(readFileSync(process.env.CHECK_RESULT, 'utf8')) : null
const set = process.env.CHECK_SET
if (process.env.CHECK_TOKEN !== 'token-value') { console.log('no token'); process.exit(3) }
const dimensions = { answer: result?.answer === 42 ? 1 : 0 }
const notes = []
if (dimensions.answer < 1) notes.push('FAIL answer result.json: ' + (result ? 'answer is ' + result.answer : 'nothing submitted'))
if (set === 'sealed') {
  const hidden = readFileSync('_sealed/case.txt', 'utf8').trim()
  dimensions['sealed-case'] = hidden === 'hidden' ? 1 : 0
}
if (process.env.CHECK_STATE) {
  const output = readFileSync(process.env.CHECK_STATE + '/out/output.txt', 'utf8').trim()
  dimensions.state = output === 'done' ? 1 : 0
  if (dimensions.state < 1) notes.push('FAIL state out/output.txt: holds ' + output)
}
console.log('reading the result')
const values = Object.values(dimensions)
console.log(JSON.stringify({ dimensions, composite: values.reduce((a, b) => a + b, 0) / values.length, notes: notes.join('\\n') }))
`

describe('a check program digest', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'check-program-'))
    await mkdir(join(dir, 'overlay', 'tests'), { recursive: true })
    await writeFile(join(dir, 'tb_check.py'), 'def verdict(n):\n    return 1 if n > 2 else 0\n')
    await writeFile(
      join(dir, 'check.py'),
      'import sys\nimport tb_check\nprint(tb_check.verdict(len(sys.argv)))\n',
    )
    await writeFile(
      join(dir, 'overlay', 'tests', 'test_outputs.py'),
      'def test_ok():\n    assert True\n',
    )
    await writeFile(join(dir, 'tasks.json'), '{"tasks":["session-window-debug"]}\n')
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('is the digest of the committed files, and running the program does not move it', async () => {
    // A record sealed over a clean directory keeps its digest: the clean capture is unchanged.
    const sealed = canonicalCandidateDigest((await captureMaterializedWorkspace(dir)).manifest)
    expect(await checkProgramDigest(dir)).toBe(sealed)

    // Running the program writes bytecode caches the way an operator's run or a test does.
    execFileSync('python3', ['check.py', 'a', 'b'], { cwd: dir })
    execFileSync('python3', [
      '-c',
      'import compileall,sys; compileall.compile_dir(sys.argv[1], quiet=1)',
      join(dir, 'overlay'),
    ])
    await writeFile(join(dir, 'stray.pyc'), 'bytecode outside a cache directory')
    expect(await readdir(join(dir, '__pycache__'))).toEqual([
      expect.stringMatching(/^tb_check\.cpython-\d+\.pyc$/),
    ])

    // A digest over every file moves with the caches, and could not be reproduced elsewhere: each
    // .pyc header carries its source's modification time. The program digest does not move.
    const everyFile = canonicalCandidateDigest((await captureMaterializedWorkspace(dir)).manifest)
    expect(everyFile).not.toBe(sealed)
    expect(await checkProgramDigest(dir)).toBe(sealed)

    // A source edit still moves it.
    await writeFile(join(dir, 'tb_check.py'), 'def verdict(n):\n    return 1\n')
    expect(await checkProgramDigest(dir)).not.toBe(sealed)
  })
})

describe('a declared check', () => {
  let root: string
  let check: DeclaredCheck
  let placement: DeclaredCheckPlacement
  let boxes: ReturnType<typeof localBoxes>
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'declared-check-'))
    const program = join(root, 'program')
    await mkdir(program)
    await writeFile(join(program, 'judge.mjs'), PROGRAM)
    const sealed = join(root, 'sealed')
    await mkdir(sealed)
    await writeFile(join(sealed, 'case.txt'), 'hidden\n')
    check = {
      program: { dir: program, digest: await checkProgramDigest(program) },
      command: [process.execPath, 'judge.mjs'],
      environment: 'node-22',
      egress: ['kb.example.test'],
      secrets: ['CHECK_TOKEN'],
      pass: 1,
      feedback: 'verbatim',
      sealed: { dir: sealed, digest: await checkProgramDigest(sealed) },
      describe: 'an answer of 42',
    }
    boxes = localBoxes(join(root, 'boxes'))
    placement = {
      client: boxes.client,
      builderAccounts: ['cust_builder'],
      env: { CHECK_TOKEN: 'token-value' },
    }
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('reads the submitted result in a fresh box with strict egress, and returns located failures', async () => {
    const verdict = await readDeclaredCheck(check, placement, {
      result: { answer: 41 },
      set: 'development',
    })
    expect(verdict).toEqual({
      pass: false,
      items: { answer: 0 },
      composite: 0,
      threshold: 1,
      failures: ['FAIL answer result.json: answer is 41'],
    })
    expect(boxes.created[0]).toEqual({
      egressPolicy: {
        mode: 'strict',
        allowDomains: ['kb.example.test'],
        includeImplicitDomains: false,
      },
      environment: 'node-22',
      // No container daemon and an in-memory home: the default box starts fastest.
      agent: false,
      ephemeral: true,
    })
  })

  it('runs a checker with an executable, a large nested input and hundreds of batched files', async () => {
    const input = join(root, 'input')
    await mkdir(join(input, 'pages'), { recursive: true })
    const fileBytes = 11 * 1024 * 1024
    await writeFile(join(input, 'pages', 'large'), Buffer.alloc(fileBytes, 98))
    for (let i = 0; i < 401; i++) await writeFile(join(input, `small-${i}`), 'x')
    await writeFile(join(input, 'check'), '#!/bin/sh\nwc -c < pages/large\n')
    await chmod(join(input, 'check'), 0o755)
    const outcome = await runIsolatedCheck({
      workspaceRoot: root,
      tree: input,
      command: ['./check'],
      box: { client: boxes.client, builderAccounts: ['cust_builder'], environment: 'node-22' },
    })
    expect(outcome.succeeded && outcome.value.stdout.trim()).toBe(String(fileBytes))
    expect(boxes.transfers).toEqual(['archive', 'tree/pages/large'])
  })

  it('gives a check that runs containers a box with a container daemon and a disk home', async () => {
    const containers: DeclaredCheck = {
      ...check,
      containers: true,
      resources: { cpuCores: 2, memoryMB: 8192, diskGB: 40 },
    }
    await readDeclaredCheck(containers, placement, { result: { answer: 42 }, set: 'development' })
    expect(boxes.created[0]).toMatchObject({ agent: true, ephemeral: false })
    // The version judge's digest names the containers only when a record sets them, so every
    // digest recorded before the field existed still matches.
    expect(declaredCheckDigest(containers)).not.toBe(declaredCheckDigest(check))
    expect(declaredCheckDigest({ ...check, containers: false })).toBe(declaredCheckDigest(check))
    expect(() =>
      assertDeclaredCheck({ ...check, containers: 'yes' as unknown as boolean }, 'record'),
    ).toThrow(/record: check containers must be a boolean/)
  })

  it('is the manager deliverable: submits pass on development cases, and a state read has no result', async () => {
    const deliverable = declaredCheckDeliverable(check, placement)
    expect(deliverable).toMatchObject({
      feedback: 'verbatim',
      sealed: true,
      describe: 'an answer of 42',
    })
    expect(await deliverable.check({ answer: 42 })).toMatchObject({
      pass: true,
      items: { answer: 1 },
    })
    expect(await deliverable.checkState?.()).toMatchObject({
      pass: false,
      failures: ['FAIL answer result.json: nothing submitted'],
    })
  })

  it('reads the run state the host captures before each read, beside the submitted result', async () => {
    const captured: string[] = []
    let output = 'draft'
    const deliverable = declaredCheckDeliverable(check, placement, {
      state: async (into) => {
        captured.push(into)
        await mkdir(join(into, 'out'))
        await writeFile(join(into, 'out', 'output.txt'), `${output}\n`)
      },
    })
    expect(await deliverable.checkState?.()).toMatchObject({
      pass: false,
      items: { answer: 0, state: 0 },
      failures: [
        'FAIL answer result.json: nothing submitted',
        'FAIL state out/output.txt: holds draft',
      ],
    })
    output = 'done'
    expect(await deliverable.check({ answer: 42 })).toMatchObject({
      pass: true,
      items: { answer: 1, state: 1 },
    })
    expect(captured).toHaveLength(2)
    // Each capture directory is Runtime's own and is gone after its read.
    for (const into of captured) await expect(access(into)).rejects.toThrow()
  })

  it('scores a version on the sealed cases, which no in-run read ever mounts', async () => {
    const judge = declaredCheckJudge(check, placement)
    const verdict = await judge.judge(
      {
        version: 1,
        runId: 'r',
        runDir: root,
        settleDigest: `sha256:${'0'.repeat(64)}`,
        result: { kind: 'winner', out: { answer: 42 } } as never,
        profile: {} as never,
      },
      new AbortController().signal,
    )
    expect(verdict).toMatchObject({
      score: 1,
      judgeDigest: judge.digest,
      check: { pass: true, items: { answer: 1, 'sealed-case': 1 } },
    })
  })

  it('treats a program that cannot run as no verdict, never as a zero', async () => {
    await expect(
      readDeclaredCheck(check, { ...placement, env: {} }, { set: 'development' }),
    ).rejects.toThrow(CheckUnavailableError)
    await expect(
      readDeclaredCheck({ ...check, secrets: [] }, placement, { set: 'development' }),
    ).rejects.toThrow(/the check program failed/)
    const judge = declaredCheckJudge({ ...check, secrets: [] }, placement)
    const verdict = await judge.judge(
      { version: 1, result: { kind: 'no-winner' } } as never,
      new AbortController().signal,
    )
    expect(verdict.score).toBeNull()
  })

  it('refuses a program whose files are not the ones the record names', async () => {
    await writeFile(join(check.program.dir, 'judge.mjs'), `${PROGRAM}\n// edited`)
    await expect(readDeclaredCheck(check, placement, { set: 'development' })).rejects.toThrow(
      /the record names sha256:/,
    )
    expect(boxes.created).toHaveLength(0)
  })

  it('refuses a check box on an account the judged run holds a key to', async () => {
    await expect(
      readDeclaredCheck(
        check,
        { ...placement, builderAccounts: ['cust_check'] },
        { set: 'development' },
      ),
    ).rejects.toThrow(CheckUnavailableError)
    expect(boxes.created).toHaveLength(0)
  })
})
