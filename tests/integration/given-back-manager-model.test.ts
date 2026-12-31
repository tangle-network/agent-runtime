/**
 * Two changes meet here. An operator's model holds for the rest of an agent's session, and a manager
 * that waits under `environmentPlaces` gives its environment, and so its session, back. The manager
 * must go on in its next environment on the model the operator chose.
 */
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { compileFixture } from '../helpers/compile-fixture'

it('a manager that gave its environment back continues on the model its operator chose', {
  timeout: 120_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'given-back-model-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const fixture = await compileFixture('tests/helpers/environment-cap-child.ts')
  onTestFinished(() => fixture.dispose())
  const args = [fixture.path, directory, 'one', 'moved', 'create', 'none']
  const ended = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 })
  const moments = await readFile(join(directory, 'moments.jsonl'), 'utf8')
  const story = `${ended.stderr}${ended.stdout}\n${moments}`
  expect(ended.status, story).toBe(0)
  expect(JSON.parse(ended.stdout.trim()), story).toMatchObject({ kind: 'winner', open: 0 })
  const models = moments
    .trim()
    .split('\n')
    .map((line): { what: string; role: string; model?: string } => JSON.parse(line))
    .flatMap(({ what, role, model }) => (what === 'create' && role === 'manager' ? [model] : []))
  expect(models[0], story).toBe('offline-test-model')
  expect(models.length, story).toBeGreaterThan(1)
  expect(new Set(models.slice(1)), story).toEqual(new Set(['operator-model']))
})
