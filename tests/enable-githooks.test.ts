import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = resolve('scripts/enable-githooks.sh')

describe('enable-githooks.sh', () => {
  let root: string
  let home: string
  let clone: string

  // Only these variables reach Git, so neither this machine's settings nor CI changes the result.
  const run = (command: string, ...args: string[]) =>
    execFileSync(command, args, {
      cwd: clone,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
    }).trim()

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'enable-githooks-'))
    home = join(root, 'home')
    clone = join(root, 'clone')
    mkdirSync(home)
    mkdirSync(clone)
    run('git', 'init', '--quiet')
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it.each([
    { existing: 'none', arrange: () => {}, expected: '.githooks' },
    {
      existing: 'global',
      arrange: () => writeFileSync(join(home, '.gitconfig'), '[core]\n\thooksPath = /own/global\n'),
      expected: '/own/global',
    },
    {
      existing: 'included by the global file',
      arrange: () => {
        writeFileSync(join(home, '.gitconfig'), '[include]\n\tpath = hooks.gitconfig\n')
        writeFileSync(join(home, 'hooks.gitconfig'), '[core]\n\thooksPath = /own/included\n')
      },
      expected: '/own/included',
    },
    {
      existing: "the clone's own",
      arrange: () => run('git', 'config', 'core.hooksPath', '/own/clone'),
      expected: '/own/clone',
    },
  ])('existing hooks path: $existing', ({ arrange, expected }) => {
    arrange()
    run('sh', script)
    expect(run('git', 'config', 'core.hooksPath')).toBe(expected)
  })
})
