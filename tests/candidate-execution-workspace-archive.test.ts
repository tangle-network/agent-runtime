import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import {
  agentCandidateWorkspaceManifestMaterialSchema,
  candidateWorkspaceSymlinkMode,
} from '@tangle-network/agent-interface'
import { type Headers, pack } from 'tar-stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  captureAgentCandidateWorkspace,
  captureAgentCandidateWorkspaceFiles,
  createAgentCandidateWorkspacePort,
  readCandidateGitTreeFiles,
} from '../src/candidate-execution'
import { embeddedCandidateArtifact, sha256Bytes } from '../src/candidate-execution/digest'
import { runCandidateGit } from '../src/candidate-execution/git-materialize'
import { verifyAgentCandidateWorkspaceArchive } from '../src/candidate-execution/workspace-archive'

// Restoration must reuse bundled Git objects instead of spawning one hashing process per staged
// file. The spy only counts: every call still runs the real git binary.
vi.mock('node:child_process', { spy: true })

const roots: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function temporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

async function rawTar(header: Headers, bytes = Buffer.alloc(0)): Promise<Uint8Array> {
  const archive = pack()
  const output = (async () => {
    const chunks: Buffer[] = []
    for await (const chunk of archive) chunks.push(chunk)
    return Buffer.concat(chunks)
  })()
  await new Promise<void>((resolveEntry, rejectEntry) => {
    archive.entry(header, bytes, (error) => (error ? rejectEntry(error) : resolveEntry()))
  })
  archive.finalize()
  return output
}

function repository(
  objectFormat: 'sha1' | 'sha256' = 'sha1',
  root: string = temporaryRoot('candidate-workspace-source-'),
): string {
  git(root, [
    'init',
    '-b',
    'main',
    ...(objectFormat === 'sha256' ? ['--object-format=sha256'] : []),
  ])
  git(root, ['config', 'user.email', 'test@example.com'])
  git(root, ['config', 'user.name', 'Test'])
  git(root, ['config', 'core.hooksPath', '/dev/null'])
  mkdirSync(join(root, 'bin'))
  writeFileSync(join(root, '.gitignore'), 'ignored-cache\n', { mode: 0o644 })
  writeFileSync(join(root, 'README.md'), 'workspace\n', { mode: 0o644 })
  writeFileSync(join(root, 'bin', 'run'), Buffer.from([0, 1, 2, 255]), { mode: 0o755 })
  chmodSync(join(root, 'bin', 'run'), 0o755)
  git(root, ['add', '.'])
  git(root, ['commit', '-m', 'base'])
  writeFileSync(join(root, 'ignored-cache'), 'not part of the task tree', { mode: 0o644 })
  return root
}

describe('candidate workspace archive', () => {
  it.each(['deleted', 'smaller'] as const)(
    'bounds staged bytes when the working file is %s',
    async (working) => {
      const source = repository()
      writeFileSync(join(source, 'README.md'), 'x'.repeat(32))
      git(source, ['add', 'README.md'])
      if (working === 'deleted') unlinkSync(join(source, 'README.md'))
      else writeFileSync(join(source, 'README.md'), 'x')
      await expect(
        captureAgentCandidateWorkspace(source, {
          includeRepository: true,
          repositoryContents: 'working-tree',
          limits: { maxFileBytes: 16 },
        }),
      ).rejects.toThrow('maxFileBytes')
      await expect(
        captureAgentCandidateWorkspace(source, {
          includeRepository: true,
          repositoryContents: 'working-tree',
          limits: { maxFileBytes: 40, maxTotalFileBytes: 40 },
        }),
      ).rejects.toThrow('maxTotalFileBytes')
    },
  )

  it('verifies staged byte limits before attempting restoration', async () => {
    const source = repository()
    writeFileSync(join(source, 'README.md'), 'x'.repeat(32))
    git(source, ['add', 'README.md'])
    unlinkSync(join(source, 'README.md'))
    const captured = await captureAgentCandidateWorkspace(source, {
      includeRepository: true,
      repositoryContents: 'working-tree',
    })
    await expect(
      verifyAgentCandidateWorkspaceArchive({
        role: 'task',
        ...captured,
        limits: { maxFileBytes: 16 },
      }),
    ).rejects.toThrow()
  })

  it.each(['configured', 'xdg-default'] as const)(
    'honors %s user Git exclusions without copying configuration',
    async (kind) => {
      const source = repository()
      const configRoot = temporaryRoot('working-tree-user-exclusions-')
      const globalConfig = join(configRoot, 'gitconfig')
      const xdg = join(configRoot, 'xdg')
      mkdirSync(join(xdg, 'git'), { recursive: true })
      const excludes =
        kind === 'configured' ? join(configRoot, 'excludes') : join(xdg, 'git', 'ignore')
      writeFileSync(globalConfig, '')
      if (kind === 'configured')
        git(source, ['config', '--file', globalConfig, 'core.excludesFile', excludes])
      writeFileSync(excludes, 'user-ignored.txt\n')
      writeFileSync(join(source, 'user-ignored.txt'), 'harmless excluded fixture')
      vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig)
      vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null')
      vi.stubEnv('XDG_CONFIG_HOME', xdg)
      expect(git(source, ['ls-files', '--others', '--exclude-standard'])).not.toContain(
        'user-ignored.txt',
      )
      const captured = await captureAgentCandidateWorkspace(source, {
        includeRepository: true,
        repositoryContents: 'working-tree',
      })
      expect(captured.snapshot.material.files.map((file) => file.path)).not.toContain(
        'user-ignored.txt',
      )
    },
  )

  it('restores the staged index independently of source Git diff settings', async () => {
    const source = repository()
    const original = Array.from({ length: 30 }, (_, index) =>
      index % 4 === 0 ? '' : `line ${index}`,
    )
    writeFileSync(join(source, 'README.md'), `${original.join('\n')}\n`)
    git(source, ['add', 'README.md'])
    git(source, ['commit', '-m', 'multiline fixture'])
    git(source, ['config', 'diff.context', '7'])
    git(source, ['config', 'diff.algorithm', 'histogram'])
    git(source, ['config', 'diff.suppressBlankEmpty', 'true'])
    original[15] = 'staged change'
    const staged = `${original.join('\n')}\n`
    writeFileSync(join(source, 'README.md'), staged)
    git(source, ['add', 'README.md'])
    const captured = await captureAgentCandidateWorkspace(source, {
      includeRepository: true,
      repositoryContents: 'working-tree',
    })
    const destination = join(temporaryRoot('working-tree-diff-settings-'), 'restored')
    await createAgentCandidateWorkspacePort().materialize({
      role: 'task',
      snapshot: captured.snapshot,
      archive: captured.archive,
      destination,
    })
    expect(git(destination, ['show', ':README.md'])).toBe(staged.trim())
    expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe(staged)
  })

  it('preserves a destination file added while restoration is in progress', async () => {
    const source = repository()
    const captured = await captureAgentCandidateWorkspace(source, {
      includeRepository: true,
      repositoryContents: 'working-tree',
    })
    const parent = temporaryRoot('working-tree-concurrent-destination-')
    const destination = join(parent, 'restored')
    mkdirSync(destination)
    const observer = watch(parent, (_event, name) => {
      if (name !== null && String(name) !== 'restored') {
        writeFileSync(join(destination, 'keep'), 'concurrent owner data')
        observer.close()
      }
    })
    try {
      await expect(
        createAgentCandidateWorkspacePort().materialize({
          role: 'task',
          snapshot: captured.snapshot,
          archive: captured.archive,
          destination,
        }),
      ).rejects.toThrow()
      expect(readFileSync(join(destination, 'keep'), 'utf8')).toBe('concurrent owner data')
    } finally {
      observer.close()
    }
  })

  it('restores staged, dirty, deleted and untracked files without changing the source', async () => {
    const source = repository()
    writeFileSync(join(source, 'README.md'), 'staged change\n')
    git(source, ['add', 'README.md'])
    writeFileSync(join(source, 'README.md'), 'later working change\n')
    const binary = Buffer.from([10, 255, 128, 0, 10, 10])
    writeFileSync(join(source, 'bin', 'run'), binary)
    writeFileSync(join(source, 'duplicate.bin'), binary)
    writeFileSync(join(source, 'empty'), '')
    git(source, ['add', 'bin/run', 'duplicate.bin', 'empty'])
    const stagedTree = git(source, ['write-tree'])
    unlinkSync(join(source, 'bin', 'run'))
    writeFileSync(join(source, 'untracked.bin'), Buffer.from([255, 0, 128, 1]))
    const beforeStatus = git(source, ['status', '--porcelain=v1', '--untracked-files=all'])
    const beforeIndex = git(source, ['show', ':README.md'])
    const beforeBinaryIndex = execFileSync('git', ['show', ':bin/run'], { cwd: source })
    const captured = await captureAgentCandidateWorkspace(source, {
      includeRepository: true,
      repositoryContents: 'working-tree',
    })
    const destination = join(temporaryRoot('working-tree-transfer-parent-'), 'restored')
    await createAgentCandidateWorkspacePort().materialize({
      role: 'task',
      snapshot: captured.snapshot,
      archive: captured.archive,
      destination,
    })
    expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('later working change\n')
    expect(git(destination, ['write-tree'])).toBe(stagedTree)
    expect(readFileSync(join(destination, 'duplicate.bin'))).toEqual(binary)
    expect(readFileSync(join(destination, 'empty'))).toEqual(Buffer.alloc(0))
    expect(git(destination, ['show', ':README.md'])).toBe(beforeIndex)
    expect(execFileSync('git', ['show', ':bin/run'], { cwd: destination })).toEqual(
      beforeBinaryIndex,
    )
    expect([...readFileSync(join(destination, 'untracked.bin'))]).toEqual([255, 0, 128, 1])
    expect(existsSync(join(destination, 'bin', 'run'))).toBe(false)
    expect(existsSync(join(destination, 'ignored-cache'))).toBe(false)
    expect(git(destination, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe(
      beforeStatus,
    )
    expect(git(source, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe(beforeStatus)
    expect(git(source, ['show', ':README.md'])).toBe(beforeIndex)
    expect(readFileSync(join(source, 'README.md'), 'utf8')).toBe('later working change\n')
    const restarted = join(temporaryRoot('working-tree-restart-parent-'), 'restored')
    await createAgentCandidateWorkspacePort().materialize({
      role: 'task',
      snapshot: JSON.parse(JSON.stringify(captured.snapshot)),
      archive: captured.archive,
      destination: restarted,
    })
    expect(git(restarted, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe(beforeStatus)
  })

  it('restores a staged index from bundled blobs without hashing every staged file', async () => {
    const source = repository()
    // The staged README blob is not reachable from HEAD, so the bundle cannot carry it and one
    // write is expected; every unchanged staged file is already bundled and must be reused.
    writeFileSync(join(source, 'README.md'), 'staged change\n')
    git(source, ['add', 'README.md'])
    const stagedStatus = git(source, ['status', '--porcelain=v1', '--untracked-files=all'])
    const stagedIndex = git(source, ['show', ':README.md'])
    const captured = await captureAgentCandidateWorkspace(source, {
      includeRepository: true,
      repositoryContents: 'working-tree',
    })
    const { spawn } = await import('node:child_process')
    // `spawn` is overloaded, so the recorded calls are pinned to the shape runCandidateGit uses.
    type SpawnCalls = Array<[command: string, args: readonly string[], options: unknown]>
    const calls = vi.mocked(spawn).mock.calls as unknown as SpawnCalls
    const before = calls.length
    const destination = join(temporaryRoot('working-tree-bundled-blobs-'), 'restored')
    await createAgentCandidateWorkspacePort().materialize({
      role: 'task',
      snapshot: captured.snapshot,
      archive: captured.archive,
      destination,
    })
    expect(calls.slice(before).filter((call) => call[1].includes('hash-object'))).toHaveLength(1)
    expect(git(destination, ['show', ':README.md'])).toBe(stagedIndex)
    expect(git(destination, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe(
      stagedStatus,
    )
    expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('staged change\n')
  })

  it('refuses an occupied destination and corrupted staged bytes before changing files', async () => {
    const source = repository()
    writeFileSync(join(source, 'README.md'), 'staged change\n')
    git(source, ['add', 'README.md'])
    const captured = await captureAgentCandidateWorkspace(source, {
      includeRepository: true,
      repositoryContents: 'working-tree',
    })
    const destination = temporaryRoot('working-tree-occupied-')
    writeFileSync(join(destination, 'keep'), 'original')
    await expect(
      createAgentCandidateWorkspacePort().materialize({
        role: 'task',
        snapshot: captured.snapshot,
        archive: captured.archive,
        destination,
      }),
    ).rejects.toThrow('must be empty')
    expect(readFileSync(join(destination, 'keep'), 'utf8')).toBe('original')
    const tampered = Uint8Array.from(captured.archive)
    const offset = Buffer.from(tampered).lastIndexOf('staged change')
    expect(offset).toBeGreaterThan(0)
    tampered[offset] = 'S'.charCodeAt(0)
    await expect(
      createAgentCandidateWorkspacePort().materialize({
        role: 'task',
        snapshot: { ...captured.snapshot, archive: embeddedCandidateArtifact(tampered) },
        archive: tampered,
        destination,
      }),
    ).rejects.toThrow('candidate Git index files do not match the captured manifest')
    expect(readFileSync(join(destination, 'keep'), 'utf8')).toBe('original')
  })

  it('requires a repository and refuses unsupported staged file types and oversized bundles', async () => {
    const source = repository()
    await expect(
      captureAgentCandidateWorkspace(source, { repositoryContents: 'working-tree' }),
    ).rejects.toThrow('requires includeRepository')
    writeFileSync(join(source, 'README.md'), 'staged change\n')
    git(source, ['add', 'README.md'])
    await expect(
      captureAgentCandidateWorkspace(source, {
        includeRepository: true,
        repositoryContents: 'working-tree',
        limits: { maxRepositoryBundleBytes: 1 },
      }),
    ).rejects.toThrow('maxRepositoryBundleBytes')
    git(source, ['update-index', '--assume-unchanged', 'README.md'])
    await expect(
      captureAgentCandidateWorkspace(source, {
        includeRepository: true,
        repositoryContents: 'working-tree',
      }),
    ).rejects.toThrow('special Git index flags')
    git(source, ['update-index', '--no-assume-unchanged', 'README.md'])
    writeFileSync(join(source, 'intent.txt'), 'not staged yet')
    git(source, ['add', '--intent-to-add', 'intent.txt'])
    await expect(
      captureAgentCandidateWorkspace(source, {
        includeRepository: true,
        repositoryContents: 'working-tree',
      }),
    ).rejects.toThrow('special Git index flags')
    git(source, ['reset', '--', 'intent.txt'])
    const blob = git(source, ['rev-parse', 'HEAD:README.md'])
    git(source, ['update-index', '--cacheinfo', `120000,${blob},README.md`])
    await expect(
      captureAgentCandidateWorkspace(source, {
        includeRepository: true,
        repositoryContents: 'working-tree',
      }),
    ).rejects.toThrow('invalid symlink target')
    await expect(readCandidateGitTreeFiles(source, git(source, ['write-tree']))).rejects.toThrow(
      'invalid symlink target',
    )
  })

  it.each(['sha1', 'sha256'] as const)(
    'captures and restores exact Git HEAD files for %s repositories',
    async (objectFormat) => {
      const source = repository(objectFormat)
      symlinkSync('../README.md', join(source, 'bin', 'instructions'))
      git(source, ['add', 'bin/instructions'])
      git(source, ['commit', '-m', 'share the repository instructions'])
      writeFileSync(join(source, 'README.md'), 'uncommitted change\n', { mode: 0o644 })
      const expectedHead = git(source, ['rev-parse', 'HEAD'])
      const expectedTree = git(source, ['rev-parse', 'HEAD^{tree}'])
      const captured = await captureAgentCandidateWorkspace(source, {
        includeRepository: true,
      })
      expect(
        agentCandidateWorkspaceManifestMaterialSchema.parse(captured.snapshot.material),
      ).toEqual(captured.snapshot.material)
      expect(
        captured.snapshot.material.files.find(({ path }) => path === 'bin/instructions'),
      ).toMatchObject({
        mode: candidateWorkspaceSymlinkMode,
        sha256: sha256Bytes(Buffer.from('../README.md')),
      })
      const destination = join(temporaryRoot('candidate-workspace-parent-'), 'restored')

      await createAgentCandidateWorkspacePort().materialize({
        role: 'task',
        snapshot: captured.snapshot,
        archive: captured.archive,
        destination,
      })

      expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('workspace\n')
      expect(readlinkSync(join(destination, 'bin', 'instructions'))).toBe('../README.md')
      expect([...readFileSync(join(destination, 'bin', 'run'))]).toEqual([0, 1, 2, 255])
      expect(git(destination, ['rev-parse', 'HEAD'])).toBe(expectedHead)
      expect(git(destination, ['rev-parse', 'HEAD^{tree}'])).toBe(expectedTree)
      expect(git(destination, ['status', '--porcelain=v1', '--untracked-files=all'])).toBe('')
      expect(captured.snapshot.material.files.map((file) => file.path)).toEqual([
        '.gitignore',
        'README.md',
        'bin/instructions',
        'bin/run',
      ])
    },
  )

  it('reads a signed tree with a large blob exactly at the file and output limits', async () => {
    const source = repository()
    const binary = Buffer.alloc(5 * 1024 * 1024, 0xff)
    writeFileSync(join(source, 'large.bin'), binary)
    git(source, ['add', 'large.bin'])
    const tree = git(source, ['write-tree'])
    const files = await readCandidateGitTreeFiles(
      source,
      tree,
      {},
      { maxFiles: 4, maxFileBytes: binary.length, maxTotalFileBytes: binary.length + 128 },
      { maxOutputBytes: binary.length },
    )
    expect(files.map(({ path }) => path)).toEqual([
      '.gitignore',
      'README.md',
      'bin/run',
      'large.bin',
    ])
    expect(binary.equals(files[3]!.bytes)).toBe(true)
  })

  it('rejects a same-size Git blob stored under the wrong object id', async () => {
    const source = repository()
    const object = git(source, ['rev-parse', 'HEAD:README.md'])
    const other = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: source,
      input: 'different\n',
      encoding: 'utf8',
    }).trim()
    const looseObject = (id: string) => join(source, '.git', 'objects', id.slice(0, 2), id.slice(2))
    unlinkSync(looseObject(object))
    copyFileSync(looseObject(other), looseObject(object))
    await expect(readCandidateGitTreeFiles(source, 'HEAD')).rejects.toThrow(
      /blob identity mismatch|git cat-file failed/,
    )
  })

  it('captures and materializes through a symlinked path prefix', async () => {
    // macOS hands out every temp path under /var, a symlink to /private/var, so a caller there
    // always supplies a root whose PREFIX is a link. Build that shape explicitly, so the
    // property is checked on a platform whose temp root is real too.
    const realParent = temporaryRoot('candidate-workspace-real-parent-')
    const source = join(realParent, 'repo')
    mkdirSync(source)
    repository('sha1', source)
    const aliasParent = join(temporaryRoot('candidate-workspace-alias-'), 'alias')
    symlinkSync(realParent, aliasParent, 'dir')
    expect(realpathSync(join(aliasParent, 'repo'))).not.toBe(join(aliasParent, 'repo'))

    const expectedHead = git(source, ['rev-parse', 'HEAD'])
    const captured = await captureAgentCandidateWorkspace(join(aliasParent, 'repo'), {
      includeRepository: true,
    })
    const destination = join(aliasParent, 'restored')
    await createAgentCandidateWorkspacePort().materialize({
      role: 'task',
      snapshot: captured.snapshot,
      archive: captured.archive,
      destination,
    })

    expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('workspace\n')
    expect(git(destination, ['rev-parse', 'HEAD'])).toBe(expectedHead)
    expect(captured.snapshot.material.files.map((file) => file.path)).toEqual([
      '.gitignore',
      'README.md',
      'bin/run',
    ])
  })

  it('still refuses a workspace root that is itself a symbolic link', async () => {
    const source = repository()
    const link = `${source}-link`
    symlinkSync(source, link, 'dir')
    await expect(captureAgentCandidateWorkspace(link, { includeRepository: true })).rejects.toThrow(
      'candidate repository root must be a real directory',
    )
  })

  it('restores a non-repository workspace and rejects archive drift', async () => {
    const source = temporaryRoot('candidate-workspace-files-')
    writeFileSync(join(source, 'input.txt'), 'exact bytes', { mode: 0o664 })
    chmodSync(join(source, 'input.txt'), 0o664)
    const captured = await captureAgentCandidateWorkspace(source)
    await verifyAgentCandidateWorkspaceArchive({
      role: 'candidate',
      snapshot: captured.snapshot,
      archive: captured.archive,
    })
    const port = createAgentCandidateWorkspacePort()
    const destination = join(temporaryRoot('candidate-workspace-parent-'), 'restored')
    await port.materialize({
      role: 'candidate',
      snapshot: captured.snapshot,
      archive: captured.archive,
      destination,
    })
    expect(readFileSync(join(destination, 'input.txt'), 'utf8')).toBe('exact bytes')
    expect(statSync(join(destination, 'input.txt')).mode & 0o777).toBe(0o664)

    const tampered = Uint8Array.from(captured.archive)
    const contentOffset = Buffer.from(tampered).indexOf('exact bytes')
    if (contentOffset < 0) throw new Error('fixture tar does not contain the file payload')
    tampered[contentOffset] = 'E'.charCodeAt(0)
    await expect(
      verifyAgentCandidateWorkspaceArchive({
        role: 'candidate',
        snapshot: { ...captured.snapshot, archive: embeddedCandidateArtifact(tampered) },
        archive: tampered,
      }),
    ).rejects.toThrow('manifest')
    await expect(
      port.materialize({
        role: 'candidate',
        snapshot: {
          ...captured.snapshot,
          archive: embeddedCandidateArtifact(tampered),
        },
        archive: tampered,
        destination: join(temporaryRoot('candidate-workspace-parent-'), 'tampered'),
      }),
    ).rejects.toThrow('manifest')
  })

  it('captures detached remote files into the same sorted immutable archive', async () => {
    const mutable = Buffer.from('before')
    const captured = await captureAgentCandidateWorkspaceFiles([
      { path: 'z.txt', mode: 0o644, bytes: mutable },
      { path: 'bin/run', mode: 0o755, bytes: Buffer.from([0, 255]) },
    ])
    mutable.fill(0)
    const destination = join(temporaryRoot('candidate-workspace-parent-'), 'remote')

    await createAgentCandidateWorkspacePort().materialize({
      role: 'candidate',
      snapshot: captured.snapshot,
      archive: captured.archive,
      destination,
    })

    expect(captured.snapshot.material.files.map((file) => file.path)).toEqual(['bin/run', 'z.txt'])
    expect(Object.isFrozen(captured.snapshot)).toBe(true)
    expect(Object.isFrozen(captured.snapshot.material)).toBe(true)
    const changedArchive = Uint8Array.from(captured.archive)
    changedArchive[0] = changedArchive[0] === 0 ? 1 : 0
    expect(captured.archive[0]).not.toBe(changedArchive[0])
    expect(readFileSync(join(destination, 'z.txt'), 'utf8')).toBe('before')
    expect([...readFileSync(join(destination, 'bin', 'run'))]).toEqual([0, 255])
    await expect(
      captureAgentCandidateWorkspaceFiles([
        { path: 'same', mode: 0o644, bytes: Buffer.alloc(0) },
        { path: 'same', mode: 0o644, bytes: Buffer.alloc(0) },
      ]),
    ).rejects.toThrow('unique and sorted')
    await expect(
      captureAgentCandidateWorkspaceFiles([
        { path: 'parent', mode: 0o644, bytes: Buffer.alloc(0) },
        { path: 'parent/child', mode: 0o644, bytes: Buffer.alloc(0) },
      ]),
    ).rejects.toThrow('unique and sorted')
    await expect(
      captureAgentCandidateWorkspaceFiles([
        { path: 'a', mode: 0o644, bytes: Buffer.alloc(0) },
        { path: 'a-', mode: 0o644, bytes: Buffer.alloc(0) },
        { path: 'a/b', mode: 0o644, bytes: Buffer.alloc(0) },
      ]),
    ).rejects.toThrow('unique and sorted')

    const getterFile = {
      path: 'getter',
      mode: 0o644 as const,
      get bytes(): Uint8Array {
        return Buffer.alloc(0)
      },
    }
    await expect(captureAgentCandidateWorkspaceFiles([getterFile])).rejects.toThrow('fixed values')

    await expect(
      captureAgentCandidateWorkspaceFiles([
        {
          path: 'shared',
          mode: 0o644,
          bytes: new Uint8Array(new SharedArrayBuffer(1)),
        },
      ]),
    ).rejects.toThrow('shared bytes')
    const crossRealmShared = runInNewContext(
      'new Uint8Array(new SharedArrayBuffer(1))',
    ) as Uint8Array
    await expect(
      captureAgentCandidateWorkspaceFiles([
        { path: 'cross-realm-shared', mode: 0o644, bytes: crossRealmShared },
      ]),
    ).rejects.toThrow('shared bytes')
    const crossRealmBytes = runInNewContext('new Uint8Array([1, 2, 3])') as Uint8Array
    const crossRealmCapture = await captureAgentCandidateWorkspaceFiles([
      { path: 'cross-realm', mode: 0o644, bytes: crossRealmBytes },
    ])
    expect(crossRealmCapture.snapshot.material.files[0]?.byteLength).toBe(3)
    const overriddenMap = [{ path: 'map', mode: 0o644 as const, bytes: Buffer.from('checked') }]
    Object.defineProperty(overriddenMap, 'map', {
      value: () => [{ path: '../unchecked', mode: 0o644, bytes: Buffer.alloc(0) }],
    })
    const overriddenMapCapture = await captureAgentCandidateWorkspaceFiles(overriddenMap)
    expect(overriddenMapCapture.snapshot.material.files[0]?.path).toBe('map')
    let lengthReads = 0
    const proxiedFiles = new Proxy(
      [{ path: 'proxy', mode: 0o644 as const, bytes: Buffer.alloc(0) }],
      {
        get(target, property, receiver) {
          if (property === 'length') {
            lengthReads++
            return lengthReads === 1 ? 1 : 10_000
          }
          return Reflect.get(target, property, receiver)
        },
      },
    )
    const proxiedCapture = await captureAgentCandidateWorkspaceFiles(proxiedFiles, {
      limits: { maxFiles: 1 },
    })
    expect(proxiedCapture.snapshot.material.files[0]?.path).toBe('proxy')
    expect(lengthReads).toBe(1)
    const iterable = Buffer.alloc(0)
    iterable[Symbol.iterator] = function* () {
      yield* Buffer.alloc(1_024)
    }
    const iterableCapture = await captureAgentCandidateWorkspaceFiles([
      { path: 'iterable', mode: 0o644, bytes: iterable },
    ])
    expect(iterableCapture.snapshot.material.files[0]?.byteLength).toBe(0)
    await expect(
      captureAgentCandidateWorkspaceFiles([
        { path: '\ud800', mode: 0o644, bytes: Buffer.alloc(0) },
      ]),
    ).rejects.toThrow('unsafe path')
    await expect(
      captureAgentCandidateWorkspaceFiles(
        [{ path: 'large', mode: 0o644, bytes: Buffer.alloc(1_024) }],
        { limits: { maxArchiveBytes: 100 } },
      ),
    ).rejects.toThrow('exceeds maxArchiveBytes')
  })

  it('stores large workspace artifacts by exact external reference', async () => {
    const stored = new Map<string, Uint8Array>()
    const outputArtifacts = {
      put: async ({ bytes, purpose }: { bytes: Uint8Array; purpose: string }) => {
        const detached = Uint8Array.from(bytes)
        const sha256 = sha256Bytes(detached)
        stored.set(sha256, detached)
        return {
          locator: {
            kind: 's3' as const,
            bucket: 'candidate-test-artifacts',
            key: `${purpose}/${sha256}`,
          },
          sha256,
          byteLength: detached.byteLength,
        }
      },
      read: async (ref: { sha256: string }) => Uint8Array.from(stored.get(ref.sha256) ?? []),
    }
    const files = [{ path: 'large', mode: 0o644 as const, bytes: Buffer.alloc(1_024, 7) }]

    await expect(
      captureAgentCandidateWorkspaceFiles(files, {
        limits: { maxEmbeddedArtifactBytes: 100 },
      }),
    ).rejects.toThrow('artifactPersistence is required')
    const captured = await captureAgentCandidateWorkspaceFiles(files, {
      limits: { maxEmbeddedArtifactBytes: 100 },
      artifactPersistence: {
        executionId: 'workspace-capture-1',
        outputArtifacts,
      },
    })

    expect('locator' in captured.snapshot.manifest).toBe(true)
    expect('locator' in captured.snapshot.archive).toBe(true)
    expect(Buffer.from(stored.get(captured.snapshot.archive.sha256) ?? [])).toEqual(
      Buffer.from(captured.archive),
    )
    const destination = join(temporaryRoot('candidate-workspace-parent-'), 'external')
    await createAgentCandidateWorkspacePort().materialize({
      role: 'candidate',
      snapshot: captured.snapshot,
      archive: captured.archive,
      destination,
    })
    expect(readFileSync(join(destination, 'large'))).toEqual(Buffer.alloc(1_024, 7))

    await expect(
      captureAgentCandidateWorkspaceFiles(files, {
        artifactPersistence: {
          executionId: 'workspace-capture-2',
          outputArtifacts: {
            put: async ({ bytes }) => ({
              locator: { kind: 's3', bucket: 'candidate-test-artifacts', key: 'missing' },
              sha256: sha256Bytes(bytes),
              byteLength: bytes.byteLength,
            }),
            read: async () => Uint8Array.from([0]),
          },
        },
      }),
    ).rejects.toThrow(/persisted candidate output/)
  })

  it('bounds archive plus decoded bytes before retaining an entry', async () => {
    const captured = await captureAgentCandidateWorkspaceFiles([
      { path: 'payload', mode: 0o644, bytes: Buffer.alloc(1_024, 7) },
    ])
    const destination = join(temporaryRoot('candidate-workspace-parent-'), 'bounded')

    await expect(
      createAgentCandidateWorkspacePort({
        limits: { maxArchiveBytes: captured.archive.byteLength + 1_023 },
      }).materialize({
        role: 'candidate',
        snapshot: captured.snapshot,
        archive: captured.archive,
        destination,
      }),
    ).rejects.toThrow('exceeds maxArchiveBytes while decoding')
  })

  it('rejects a capture whose archive plus entries exceed maxArchiveBytes', async () => {
    const files = [
      { path: 'payload', mode: 0o644, bytes: Buffer.alloc(2_048, 5) },
      { path: 'small', mode: 0o644, bytes: Buffer.from('tiny') },
    ]
    const accepted = await captureAgentCandidateWorkspaceFiles(files)
    const combined =
      accepted.archive.byteLength + files.reduce((total, file) => total + file.bytes.byteLength, 0)
    await expect(
      captureAgentCandidateWorkspaceFiles(files, { limits: { maxArchiveBytes: combined - 1 } }),
    ).rejects.toThrow(`requires maxArchiveBytes >= ${combined}`)
    const exact = await captureAgentCandidateWorkspaceFiles(files, {
      limits: { maxArchiveBytes: combined },
    })
    expect(exact.archive.byteLength).toBe(accepted.archive.byteLength)
    await verifyAgentCandidateWorkspaceArchive({
      role: 'candidate',
      snapshot: exact.snapshot,
      archive: exact.archive,
      limits: { maxArchiveBytes: combined },
    })
  })

  it('rejects unsafe, linked, and noncanonical tar entries', async () => {
    const baseline = await captureAgentCandidateWorkspaceFiles([])
    const port = createAgentCandidateWorkspacePort()
    const cases = [
      {
        label: 'traversal',
        archive: await rawTar({ name: 'workspace/../escape', mode: 0o644, type: 'file' }),
        error: /unsafe path/,
      },
      ...(await Promise.all(
        ['.agent-home/.codex/auth.json', 'nested/.agent-home/.codex/auth.json'].map(
          async (path) => ({
            label: 'native-home',
            archive: await rawTar({ name: `workspace/${path}`, mode: 0o644, type: 'file' }),
            error: /unsafe path/,
          }),
        ),
      )),
      {
        label: 'symlink',
        archive: await rawTar({
          name: 'workspace/link',
          mode: 0o755,
          type: 'symlink',
          linkname: '/etc/passwd',
        }),
        error: /invalid entry/,
      },
      {
        label: 'noncanonical',
        archive: await rawTar(
          {
            name: 'workspace/input.txt',
            mode: 0o644,
            uid: 1,
            gid: 1,
            mtime: new Date(0),
            type: 'file',
          },
          Buffer.from('input'),
        ),
        error: /not canonical/,
      },
    ]

    for (const attack of cases) {
      const destination = join(temporaryRoot('candidate-workspace-parent-'), attack.label)
      await expect(
        port.materialize({
          role: 'candidate',
          snapshot: { ...baseline.snapshot, archive: embeddedCandidateArtifact(attack.archive) },
          archive: attack.archive,
          destination,
        }),
      ).rejects.toThrow(attack.error)
      expect(existsSync(destination)).toBe(false)
    }
  })

  it('round-trips long and non-ASCII paths through canonical tar headers', async () => {
    const longPath = `${Array.from({ length: 6 }, (_, index) => `${index}-${'x'.repeat(48)}`).join('/')}/caf\u00e9.txt`
    const captured = await captureAgentCandidateWorkspaceFiles([
      { path: longPath, mode: 0o644, bytes: Buffer.from('long path') },
    ])
    const destination = join(temporaryRoot('candidate-workspace-parent-'), 'long-path')

    await createAgentCandidateWorkspacePort().materialize({
      role: 'candidate',
      snapshot: captured.snapshot,
      archive: captured.archive,
      destination,
    })

    expect(readFileSync(join(destination, longPath), 'utf8')).toBe('long path')
  })

  it('rejects symbolic and hard links instead of following them', async () => {
    const symlinkRoot = temporaryRoot('candidate-workspace-symlink-')
    writeFileSync(join(symlinkRoot, 'target'), 'secret', { mode: 0o644 })
    symlinkSync('target', join(symlinkRoot, 'link'))
    await expect(captureAgentCandidateWorkspace(symlinkRoot)).rejects.toThrow('symlink')

    const hardlinkRoot = temporaryRoot('candidate-workspace-hardlink-')
    writeFileSync(join(hardlinkRoot, 'target'), 'shared', { mode: 0o644 })
    linkSync(join(hardlinkRoot, 'target'), join(hardlinkRoot, 'link'))
    await expect(captureAgentCandidateWorkspace(hardlinkRoot)).rejects.toThrow('hard-linked')
  })

  it('enforces archive limits before parsing or writing', async () => {
    const source = temporaryRoot('candidate-workspace-limits-')
    writeFileSync(join(source, 'input.txt'), 'bounded', { mode: 0o644 })
    const captured = await captureAgentCandidateWorkspace(source)
    const port = createAgentCandidateWorkspacePort({
      limits: { maxArchiveBytes: captured.archive.byteLength - 1 },
    })
    await expect(
      port.materialize({
        role: 'candidate',
        snapshot: captured.snapshot,
        archive: captured.archive,
        destination: join(temporaryRoot('candidate-workspace-parent-'), 'limited'),
      }),
    ).rejects.toThrow('exceeds maxArchiveBytes')

    const sparse = join(source, 'sparse.bin')
    writeFileSync(sparse, '', { mode: 0o644 })
    chmodSync(sparse, 0o644)
    truncateSync(sparse, 1024 * 1024)
    await expect(
      captureAgentCandidateWorkspace(source, { limits: { maxFileBytes: 1_024 } }),
    ).rejects.toThrow('exceeds maxFileBytes')
  })

  it('does not run ambient Git commands while capturing or restoring a repository', async () => {
    const source = repository()
    const configRoot = temporaryRoot('candidate-workspace-git-config-')
    const marker = join(configRoot, 'fsmonitor-ran')
    const fsmonitor = join(configRoot, 'fsmonitor.sh')
    writeFileSync(fsmonitor, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
    chmodSync(fsmonitor, 0o755)
    git(source, ['config', 'core.fsmonitor', fsmonitor])
    await runCandidateGit(source, ['status', '--porcelain=v1', '--untracked-files=all'])
    const protectedCapture = await captureAgentCandidateWorkspace(source, {
      includeRepository: true,
    })
    await createAgentCandidateWorkspacePort().materialize({
      role: 'task',
      snapshot: protectedCapture.snapshot,
      archive: protectedCapture.archive,
      destination: join(temporaryRoot('candidate-workspace-parent-'), 'restored'),
    })
    expect(existsSync(marker)).toBe(false)
  })

  it('rejects repository object-store indirection before capture', async () => {
    const source = repository()
    const alternateObjects = join(temporaryRoot('candidate-workspace-alternate-'), 'objects')
    mkdirSync(alternateObjects)
    mkdirSync(join(source, '.git', 'objects', 'info'), { recursive: true })
    writeFileSync(join(source, '.git', 'objects', 'info', 'alternates'), `${alternateObjects}\n`)

    await expect(
      captureAgentCandidateWorkspace(source, { includeRepository: true }),
    ).rejects.toThrow('forbidden Git alternates')
  })

  it('rejects object-store indirection inherited by a linked worktree', async () => {
    const source = repository()
    const linked = temporaryRoot('candidate-workspace-linked-')
    rmSync(linked, { recursive: true, force: true })
    git(source, ['worktree', 'add', '--detach', linked])
    const alternateObjects = join(temporaryRoot('candidate-workspace-alternate-'), 'objects')
    mkdirSync(alternateObjects)
    mkdirSync(join(source, '.git', 'objects', 'info'), { recursive: true })
    writeFileSync(join(source, '.git', 'objects', 'info', 'alternates'), `${alternateObjects}\n`)

    await expect(
      captureAgentCandidateWorkspace(linked, { includeRepository: true }),
    ).rejects.toThrow('forbidden Git alternates')
  })
})
