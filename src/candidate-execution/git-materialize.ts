import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  type AgentCandidateCode,
  type AgentCandidateGitHubRepository,
  type AgentCandidateGitHubResource,
  type AgentCandidateWorkspaceManifestMaterial,
  candidateWorkspaceSymlinkMode,
} from '@tangle-network/agent-interface'
import { hasControlCharacter } from '../path-control-characters'

import { assertWorkspaceManifest, candidateWorkspaceManifest, verifyBytes } from './artifacts'
import { canonicalCandidateBytes } from './digest'
import type {
  AgentCandidateExecutorTaskOutcomeCapture,
  AgentCandidateRepositoryPort,
} from './types'
import { captureAgentCandidateWorkspaceFiles, workspaceLimits } from './workspace-archive'
import { assertWorkspaceSymlinks } from './workspace-symlinks'

interface GitResult {
  stdout: Buffer
  stderr: Buffer
}

export async function verifyCandidateCode(
  code: AgentCandidateCode,
  repositories: AgentCandidateRepositoryPort,
  patchBytes?: Uint8Array,
  expectedWorkspace?: AgentCandidateWorkspaceManifestMaterial,
): Promise<string | undefined> {
  if (code.kind === 'disabled') return undefined
  const repositoryRoot = await verifiedRepositoryRoot(code.repository, repositories)
  await assertCommitAndBaseTree(repositoryRoot, code.baseCommit, code.baseTree)

  if (code.kind === 'no-op') {
    await verifyCodeTree(repositoryRoot, code.baseTree, expectedWorkspace)
    return code.baseTree
  }
  if (!patchBytes) throw new Error('git-patch candidate is missing verified patch bytes')

  const temporary = await mkdtemp(join(tmpdir(), 'agent-candidate-git-'))
  try {
    const indexFile = join(temporary, 'index')
    await runCandidateGit(repositoryRoot, ['read-tree', code.baseTree], undefined, {
      GIT_INDEX_FILE: indexFile,
    })
    await runCandidateGit(
      repositoryRoot,
      ['apply', '--cached', '--binary', '--whitespace=nowarn', '-'],
      patchBytes,
      { GIT_INDEX_FILE: indexFile },
    )
    const candidateTree = (
      await runCandidateGit(repositoryRoot, ['write-tree'], undefined, {
        GIT_INDEX_FILE: indexFile,
      })
    ).stdout
      .toString('utf8')
      .trim()
    if (candidateTree !== code.candidateTree) {
      throw new Error(
        `git patch materialized tree ${candidateTree} does not match ${code.candidateTree}`,
      )
    }
    await verifyCodeTree(repositoryRoot, candidateTree, expectedWorkspace)
    return candidateTree
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function verifyCodeTree(
  repositoryRoot: string,
  tree: string,
  expectedWorkspace?: AgentCandidateWorkspaceManifestMaterial,
): Promise<void> {
  if (!expectedWorkspace) return assertSafeTree(repositoryRoot, tree)
  const files = await readCandidateGitTreeFiles(
    repositoryRoot,
    tree,
    {},
    workspaceLimits(undefined),
  )
  assertWorkspaceManifest(candidateWorkspaceManifest(files), expectedWorkspace)
}

export async function readCandidateGitHubResource(
  resource: AgentCandidateGitHubResource,
  repositories: AgentCandidateRepositoryPort,
): Promise<Uint8Array> {
  const repositoryRoot = await verifiedRepositoryRoot(resource.repository, repositories)
  const commitType = (
    await runCandidateGit(repositoryRoot, ['cat-file', '-t', resource.commit])
  ).stdout
    .toString('utf8')
    .trim()
  if (commitType !== 'commit') {
    throw new Error(`GitHub resource commit is not a commit object: ${resource.commit}`)
  }
  const listing = (
    await runCandidateGit(repositoryRoot, ['ls-tree', '-z', resource.commit, '--', resource.path])
  ).stdout
  const entries = parseTreeEntries(listing)
  if (entries.length !== 1 || entries[0]?.path !== resource.path) {
    throw new Error(`GitHub resource path is not one exact file: ${resource.path}`)
  }
  const entry = entries[0]
  if (entry?.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
    throw new Error(`GitHub resource path is not a regular Git blob: ${resource.path}`)
  }
  const bytes = (await runCandidateGit(repositoryRoot, ['cat-file', 'blob', entry.object])).stdout
  verifyBytes(bytes, resource.sha256, resource.byteLength, `GitHub resource ${resource.path}`)
  return Uint8Array.from(bytes)
}

export async function verifyTaskCheckout(
  taskRoot: string,
  expected: { baseCommit: string; baseTree: string },
  signal?: AbortSignal,
): Promise<void> {
  const root = resolve(taskRoot)
  const git = (args: string[]) => runCandidateGit(root, args, undefined, {}, { signal })
  const head = (await git(['rev-parse', 'HEAD'])).stdout.toString('utf8').trim()
  if (head !== expected.baseCommit) {
    throw new Error(`task checkout HEAD ${head} does not match ${expected.baseCommit}`)
  }
  const tree = (await git(['rev-parse', 'HEAD^{tree}'])).stdout.toString('utf8').trim()
  if (tree !== expected.baseTree) {
    throw new Error(`task checkout base tree ${tree} does not match ${expected.baseTree}`)
  }
}

export interface CaptureAgentCandidateTaskPatchOptions {
  /** Evaluator-owned checkout at the admitted task base. */
  readonly repositoryRoot: string
  readonly baseCommit: string
  readonly baseTree: string
  /** Exact binary diff captured after the candidate has stopped. */
  readonly patch: Uint8Array
  readonly signal?: AbortSignal
}

/** Reconstruct the workspace capture from an evaluator-owned binary diff. */
export async function captureAgentCandidateTaskPatch(
  options: CaptureAgentCandidateTaskPatchOptions,
): Promise<Extract<AgentCandidateExecutorTaskOutcomeCapture, { kind: 'workspace' }>> {
  const patch = Uint8Array.from(options.patch)
  const limits = workspaceLimits({ maxEmbeddedArtifactBytes: 512 * 1024 * 1024 })
  return await withTaskOutcomePatch({ ...options, patch }, async ({ resultTree, readFiles }) => {
    const captured = await captureAgentCandidateWorkspaceFiles(await readFiles(limits), { limits })
    options.signal?.throwIfAborted()
    return {
      kind: 'workspace',
      resultTree,
      afterState: captured.snapshot.material,
      archive: captured.archive,
      gitDiff: patch,
    }
  })
}

/** Verify the evaluator's capture against an independent reconstruction from the admitted base. */
export async function verifyTaskOutcomePatch(
  input: CaptureAgentCandidateTaskPatchOptions & {
    resultTree: string
    afterState: AgentCandidateWorkspaceManifestMaterial
  },
): Promise<{ resultTree: string; resultCommit: string }> {
  return await withTaskOutcomePatch(input, async ({ resultTree, readFiles, git }) => {
    if (resultTree !== input.resultTree) {
      throw new Error(
        `task outcome patch materialized tree ${resultTree} does not match ${input.resultTree}`,
      )
    }
    const observed = candidateWorkspaceManifest(await readFiles())
    if (
      !Buffer.from(canonicalCandidateBytes(observed)).equals(
        Buffer.from(canonicalCandidateBytes(input.afterState)),
      )
    ) {
      throw new Error('task outcome after-state does not match the materialized result tree')
    }
    const resultCommit = await git(
      ['commit-tree', resultTree, '-p', input.baseCommit],
      Buffer.from('candidate task outcome\n', 'utf8'),
      {
        GIT_AUTHOR_NAME: 'Tangle Evaluator',
        GIT_AUTHOR_EMAIL: 'evaluator@tangle.tools',
        GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
        GIT_COMMITTER_NAME: 'Tangle Evaluator',
        GIT_COMMITTER_EMAIL: 'evaluator@tangle.tools',
        GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
      },
    )
    const committedTree = await git(['rev-parse', `${resultCommit}^{tree}`])
    if (committedTree !== resultTree) {
      throw new Error('task outcome evaluator commit does not bind the verified result tree')
    }
    return { resultTree, resultCommit }
  })
}

async function withTaskOutcomePatch<T>(
  input: CaptureAgentCandidateTaskPatchOptions,
  read: (sandbox: {
    resultTree: string
    git: (args: string[], bytes?: Uint8Array, env?: Record<string, string>) => Promise<string>
    readFiles: (
      limits?: Parameters<typeof readCandidateGitTreeFiles>[3],
    ) => ReturnType<typeof readCandidateGitTreeFiles>
  }) => Promise<T>,
): Promise<T> {
  const repositoryRoot = resolve(input.repositoryRoot)
  const { signal } = input
  await verifyTaskCheckout(repositoryRoot, input, signal)
  const gitDir = resolve(
    (
      await runCandidateGit(
        repositoryRoot,
        ['rev-parse', '--absolute-git-dir'],
        undefined,
        {},
        {
          signal,
        },
      )
    ).stdout
      .toString('utf8')
      .trim(),
  )
  if ((await realpath(gitDir)) !== gitDir || gitDir.includes(':')) {
    throw new Error('task Git object store has an unsupported path')
  }
  await assertNoGitIndirection(repositoryRoot, gitDir, 'task repository', signal)
  const originalObjects = await realpath(
    resolve(
      repositoryRoot,
      (
        await runCandidateGit(
          repositoryRoot,
          ['rev-parse', '--git-path', 'objects'],
          undefined,
          {},
          {
            signal,
          },
        )
      ).stdout
        .toString('utf8')
        .trim(),
    ),
  )
  if (originalObjects.includes(':')) {
    throw new Error('task Git object store has an unsupported path')
  }

  const temporary = await mkdtemp(join(tmpdir(), 'agent-candidate-task-outcome-'))
  try {
    const objectDirectory = join(temporary, 'objects')
    await mkdir(objectDirectory)
    const environment = {
      GIT_INDEX_FILE: join(temporary, 'index'),
      GIT_OBJECT_DIRECTORY: objectDirectory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: originalObjects,
    }
    const git = async (args: string[], bytes?: Uint8Array, env = {}) =>
      (
        await runCandidateGit(repositoryRoot, args, bytes, { ...environment, ...env }, { signal })
      ).stdout
        .toString('utf8')
        .trim()
    await git(['read-tree', input.baseTree])
    if (input.patch.byteLength > 0) {
      await git(['apply', '--cached', '--binary', '--whitespace=nowarn', '-'], input.patch)
    }
    const resultTree = await git(['write-tree'])
    return await read({
      resultTree,
      git,
      async readFiles(limits) {
        const files = await readCandidateGitTreeFiles(
          repositoryRoot,
          resultTree,
          environment,
          limits,
          {
            signal,
          },
        )
        if (files.length === 0) throw new Error('candidate Git tree cannot be empty')
        return files
      },
    })
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function verifiedRepositoryRoot(
  repository: AgentCandidateGitHubRepository,
  repositories: AgentCandidateRepositoryPort,
): Promise<string> {
  const repositoryRoot = resolve(await repositories.resolve(repository))
  const rootStats = await stat(repositoryRoot)
  if (!rootStats.isDirectory()) throw new Error('candidate repository path is not a directory')

  const origin = (await runCandidateGit(repositoryRoot, ['remote', 'get-url', 'origin'])).stdout
    .toString('utf8')
    .trim()
  const actual = parseGitHubRemote(origin)
  if (!actual || actual.owner !== repository.owner || actual.repo !== repository.repo) {
    throw new Error(
      `local repository origin ${origin || '<missing>'} does not match github.com/${repository.owner}/${repository.repo}`,
    )
  }

  const gitDirText = (
    await runCandidateGit(repositoryRoot, ['rev-parse', '--absolute-git-dir'])
  ).stdout
    .toString('utf8')
    .trim()
  const gitDir = resolve(gitDirText)
  await assertNoGitIndirection(repositoryRoot, gitDir, 'candidate repository')
  return repositoryRoot
}

export async function assertNoGitIndirection(
  repositoryRoot: string,
  gitDir: string,
  label: string,
  signal?: AbortSignal,
): Promise<void> {
  const git = (args: string[]) => runCandidateGit(repositoryRoot, args, undefined, {}, { signal })
  const replacements = (await git(['for-each-ref', '--format=%(refname)', 'refs/replace'])).stdout
    .toString('utf8')
    .trim()
  if (replacements) throw new Error(`${label} contains Git replace refs`)
  // `--git-common-dir` answers relative to the worktree for an ordinary repository, so the
  // path is resolved against a root the caller supplied and carries whatever symlinks that
  // root carries. Read the object store through its RESOLVED path: the alternates below must
  // be read at the real location, and a symlinked prefix is the OS's own doing on macOS,
  // where a temp root lives under /var, a symlink to /private/var.
  const commonDir = await realpath(
    resolve(
      repositoryRoot,
      (await git(['rev-parse', '--git-common-dir'])).stdout.toString('utf8').trim(),
    ),
  )
  if (commonDir.includes(':')) {
    throw new Error(`${label} Git common directory has an unsupported path`)
  }
  for (const objectRoot of new Set([gitDir, commonDir])) {
    for (const name of ['alternates', 'http-alternates']) {
      const path = join(objectRoot, 'objects', 'info', name)
      try {
        const contents = await readFile(path, 'utf8')
        if (contents.trim()) throw new Error(`${label} uses forbidden Git ${name}`)
      } catch (error) {
        if (!isNoEntry(error)) throw error
      }
    }
  }
}

async function assertCommitAndBaseTree(
  repositoryRoot: string,
  commit: string,
  expectedTree: string,
): Promise<void> {
  const type = (await runCandidateGit(repositoryRoot, ['cat-file', '-t', commit])).stdout
    .toString('utf8')
    .trim()
  if (type !== 'commit') throw new Error(`candidate base object is not a commit: ${commit}`)
  const actualTree = (
    await runCandidateGit(repositoryRoot, ['rev-parse', `${commit}^{tree}`])
  ).stdout
    .toString('utf8')
    .trim()
  if (actualTree !== expectedTree) {
    throw new Error(`candidate base commit tree ${actualTree} does not match ${expectedTree}`)
  }
}

async function assertSafeTree(
  repositoryRoot: string,
  tree: string,
  environment: Record<string, string> = {},
): Promise<void> {
  const listing = (
    await runCandidateGit(
      repositoryRoot,
      ['ls-tree', '-rz', '--full-tree', tree],
      undefined,
      environment,
    )
  ).stdout
  const entries = parseTreeEntries(listing)
  if (entries.length === 0) throw new Error('candidate Git tree cannot be empty')
  const files: Array<{ path: string; mode: number; bytes: Uint8Array }> = entries.map((entry) => ({
    path: entry.path,
    mode: workspaceGitFileMode(entry),
    bytes: Buffer.alloc(0),
  }))
  for (const [index, entry] of entries.entries()) {
    const file = files[index]!
    if (file.mode === candidateWorkspaceSymlinkMode) {
      file.bytes = (
        await runCandidateGit(
          repositoryRoot,
          ['cat-file', 'blob', entry.object],
          undefined,
          environment,
        )
      ).stdout
    }
  }
  assertWorkspaceSymlinks(files)
}

/** Read the exact regular files and contained symbolic links of one signed Git tree. */
export async function readCandidateGitTreeFiles(
  repositoryRoot: string,
  tree: string,
  environment: Record<string, string> = {},
  limits?: { maxFiles: number; maxFileBytes: number; maxTotalFileBytes: number },
  options: { maxOutputBytes?: number; signal?: AbortSignal } = {},
): Promise<Array<{ path: string; mode: number; bytes: Uint8Array }>> {
  const listing = (
    await runCandidateGit(
      repositoryRoot,
      ['ls-tree', '-rzl', '--full-tree', tree],
      undefined,
      environment,
      options,
    )
  ).stdout
  const files: Array<{ path: string; mode: number; bytes: Uint8Array }> = []
  const entries = parseTreeEntries(listing)
  if (limits && entries.length > limits.maxFiles) {
    throw new Error('candidate Git tree exceeds maxFiles')
  }
  let totalBytes = 0
  for (const entry of entries) {
    const mode = workspaceGitFileMode(entry)
    if (entry.size === undefined) {
      throw new Error(`candidate Git tree is missing blob size: ${entry.path}`)
    }
    if (limits && entry.size > limits.maxFileBytes) {
      throw new Error(`candidate Git tree file exceeds maxFileBytes: ${entry.path}`)
    }
    totalBytes += entry.size
    if (limits && totalBytes > limits.maxTotalFileBytes) {
      throw new Error('candidate Git tree exceeds maxTotalFileBytes')
    }
    const bytes = (
      await runCandidateGit(
        repositoryRoot,
        ['cat-file', 'blob', entry.object],
        undefined,
        environment,
        options,
      )
    ).stdout
    if (bytes.byteLength !== entry.size) {
      throw new Error(`candidate Git blob size changed: ${entry.path}`)
    }
    files.push({
      path: entry.path,
      mode,
      bytes: Uint8Array.from(bytes),
    })
  }
  assertWorkspaceSymlinks(files)
  return files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

function workspaceGitFileMode(entry: { type: string; mode: string; path: string }): number {
  assertSafeGitPath(entry.path)
  if (entry.type === 'blob') {
    if (entry.mode === '100644') return 0o644
    if (entry.mode === '100755') return 0o755
    if (entry.mode === '120000') return candidateWorkspaceSymlinkMode
  }
  throw new Error(`candidate Git tree contains a submodule or unsupported file: ${entry.path}`)
}

function parseTreeEntries(bytes: Uint8Array): Array<{
  mode: string
  type: string
  object: string
  size?: number
  path: string
}> {
  const raw = Buffer.from(bytes)
  const decoded = raw.toString('utf8')
  if (!Buffer.from(decoded, 'utf8').equals(raw)) {
    throw new Error('candidate Git tree contains a non-UTF-8 path')
  }
  const rows = decoded.split('\0').filter(Boolean)
  return rows.map((row) => {
    const tab = row.indexOf('\t')
    const header = row.slice(0, tab).split(' ').filter(Boolean)
    const path = row.slice(tab + 1)
    const [mode, type, object, sizeText] = header
    if (tab < 1 || !mode || !type || !object || !path) {
      throw new Error('malformed Git tree entry')
    }
    const size = sizeText && /^\d+$/.test(sizeText) ? Number(sizeText) : undefined
    if (size !== undefined && !Number.isSafeInteger(size)) {
      throw new Error('candidate Git tree entry size exceeds the safe integer range')
    }
    return { mode, type, object, ...(size === undefined ? {} : { size }), path }
  })
}

function assertSafeGitPath(path: string): void {
  if (
    !path ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    hasControlCharacter(path) ||
    path.split('/').some((part) => !part || part === '.' || part === '..') ||
    path.split('/')[0]?.toLowerCase() === '.git'
  ) {
    throw new Error(`candidate Git tree contains an unsafe path: ${path}`)
  }
}

function parseGitHubRemote(value: string): { owner: string; repo: string } | undefined {
  const match = value.match(
    /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+)\/([^/]+?)(?:\.git)?$/,
  )
  if (!match?.[1] || !match[2]) return undefined
  return { owner: match[1], repo: match[2] }
}

export async function runCandidateGit(
  repositoryRoot: string,
  args: string[],
  input?: Uint8Array,
  extraEnv: Record<string, string> = {},
  options: {
    maxOutputBytes?: number
    readUserExclusions?: boolean
    signal?: AbortSignal | undefined
  } = {},
): Promise<GitResult> {
  options.signal?.throwIfAborted()
  if (
    options.readUserExclusions &&
    (args.length !== 7 ||
      args.slice(0, 4).join(',') !== 'config,--includes,--path,--default' ||
      args.slice(5).join(',') !== '--get,core.excludesFile')
  ) {
    throw new Error('user Git configuration may only supply the effective exclusion path')
  }
  if (
    options.maxOutputBytes !== undefined &&
    (!Number.isSafeInteger(options.maxOutputBytes) || options.maxOutputBytes < 0)
  ) {
    throw new Error('candidate Git maxOutputBytes must be a nonnegative safe integer')
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  ) as Record<string, string>
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    LC_ALL: 'C',
    ...extraEnv,
  })
  // Only this read-only config query can consult user configuration. Commands which read blobs,
  // bundle, or restore a repository retain isolation from credentials and executable settings.
  if (options.readUserExclusions) {
    for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']) {
      delete env[name]
      if (process.env[name] !== undefined) env[name] = process.env[name]
    }
  }
  const fullArgs = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-c',
    'protocol.file.allow=never',
    '-C',
    repositoryRoot,
    ...args,
  ]
  return await new Promise((resolveResult, reject) => {
    const child = spawn('git', fullArgs, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      signal: options.signal,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputBytes = 0
    let exceeded = false
    function retain(chunks: Buffer[], chunk: Buffer): void {
      if (exceeded) return
      outputBytes += chunk.byteLength
      if (options.maxOutputBytes !== undefined && outputBytes > options.maxOutputBytes) {
        exceeded = true
        child.kill('SIGKILL')
        return
      }
      chunks.push(chunk)
    }
    child.stdout.on('data', (chunk: Buffer) => retain(stdout, chunk))
    child.stderr.on('data', (chunk: Buffer) => retain(stderr, chunk))
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('close', (code, signal) => {
      if (exceeded) {
        reject(new Error('candidate Git command exceeds maxOutputBytes'))
        return
      }
      const out = Buffer.concat(stdout)
      const err = Buffer.concat(stderr)
      if (code !== 0) {
        reject(
          new Error(
            `git ${args[0] ?? '<command>'} failed (${signal ?? code}): ${err.toString('utf8').trim()}`,
          ),
        )
        return
      }
      resolveResult({ stdout: out, stderr: err })
    })
    if (input) child.stdin.end(input)
    else child.stdin.end()
  })
}

function isNoEntry(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'ENOENT'
  )
}
