import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { onTestFinished } from 'vitest'
import { readGateDecisions } from '../../../src/runtime/supervise/graph-decisions'
import { createFileRunContext } from '../../../src/runtime/supervise/run-context'

export const agent = (id: string): string =>
  `  - { id: ${id}, profile: { harness: cli-base, model: { provider: offline, default: offline/${id} } } }`
export const directive = 'directive: { surface: delegates/worker-brief, version: 1 }'

/** build forks: one branch asks the owner, the other goes on without them. */
export const flowYaml = (gateDefault = '', rest = ''): string => `
nodes:
${['build', 'brief', 'docs', 'index', 'ship', 'tell'].map(agent).join('\n')}
gates:
  - { id: owner, question: 'Ship it?', choices: [ship, hold]${gateDefault} }
entry: [build]
edges:
  - { kind: routes, from: build, to: [brief, docs], ${directive} }
  - { kind: routes, from: docs, to: index, ${directive} }
  - { kind: routes, from: brief, to: owner, evidence: [build], ${directive} }
  - { kind: routes, from: owner, to: ship, when: { pointer: /choice, equals: ship }, ${directive} }
  - { kind: routes, from: owner, to: { stop: held }, when: { pointer: /choice, equals: hold }, ${directive} }
  - { kind: routes, from: ship, to: tell, evidence: [owner], ${directive} }
budget: { maxIterations: 60${rest} }
check: { node: tell, pointer: /task/evidence/owner/choice, equals: ship }
`

export async function place(yaml: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'owner-decision-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'flow.yaml'), yaml)
  return directory
}

export async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
  const giveUp = Date.now() + 45_000
  while (!(await holds())) {
    if (Date.now() > giveUp) throw new Error(`timed out waiting until ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** The directory's flow in a process of its own, with this source or an older checkout's. */
export function startFlow(
  directory: string,
  {
    source = fileURLToPath(new URL('../../..', import.meta.url)),
    choice,
  }: { readonly source?: string; readonly choice?: string } = {},
) {
  const fixture = join(source, 'tests/integration/fixtures/owner-decision-flow.ts')
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fixture,
      'own-process',
      directory,
      ...(choice === undefined ? [] : [choice]),
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  )
  const exited = new Promise((resolve) =>
    child.once('exit', (code, signal) => resolve(signal ?? code)),
  )
  onTestFinished(() => void child.kill('SIGKILL'))
  return {
    exited,
    kill: () => {
      child.kill('SIGKILL')
      return exited
    },
  }
}

export const asked = (directory: string) => readGateDecisions(join(directory, 'run'))
export const journaled = async (directory: string) =>
  (await createFileRunContext(join(directory, 'run')).journal.loadTree('owner-decision')) ?? []
export const gateRows = async (directory: string) =>
  (await journaled(directory)).flatMap((event) =>
    event.kind === 'edge' && event.gate ? [event.gate] : [],
  )
