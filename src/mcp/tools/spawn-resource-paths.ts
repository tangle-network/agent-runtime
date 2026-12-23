import { createHash } from 'node:crypto'
import { type FileHandle, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { isRecord } from '@tangle-network/agent-core'
import type { ExecRequest, ExecResult } from '@tangle-network/agent-interface'
import { causeChain } from '../../runtime/supervise/error-message'
import { UNAVAILABLE_STATUSES } from '../../runtime/supervise/upstream-unavailable'

/**
 * Inline resources a manager hands a child by path. `{ kind: 'inline', name, path }` is read by the
 * coordination server into ordinary `content`, so the model does not transcribe the bytes.
 * {@link SpawnResourceReader} is either a host directory (descriptor-identity checks) or the
 * manager's own execution environment, because the coordination server cannot see a sandbox
 * filesystem.
 *
 * A file inside the workspace is read however its path is written: absolute, `~/`, relative to the
 * workspace root, or relative to the one top-level folder that holds it. A file that is not UTF-8
 * text is mounted as base64 beside its name, and the child is told how to restore it. A path that
 * resolves outside the workspace, a missing or irregular file, and a file over
 * {@link SPAWN_RESOURCE_PATH_MAX_BYTES} are refused with the call that would work.
 *
 * On 2026-12-21 two managers lost 20 of 49 launches here: 8 to absolute paths, 8 to the relative
 * form the refusal then asked for (it named "the workspace", they wrote paths from the project
 * folder inside it), and 4 to archives.
 */
export const SPAWN_RESOURCE_PATH_MAX_BYTES = 4 * 1024 * 1024
/** Base64 turns 3 bytes into 4 characters, and the characters are what the limit above holds. */
const BINARY_MAX_BYTES = (SPAWN_RESOURCE_PATH_MAX_BYTES / 4) * 3

/** One successful read: what the child receives, plus the identity the journal records. */
export interface SpawnResourceBytes {
  /** The file's text, or its base64 when `encoding` says so. */
  readonly content: string
  /** Size and digest of the file itself, whatever `content` holds. */
  readonly byteLength: number
  readonly sha256: string
  /** Set when the file is not UTF-8 text. */
  readonly encoding?: 'base64'
  /** The absolute path the bytes came from, when the reader knows it. */
  readonly readFrom?: string
}

export type SpawnResourceRead =
  | ({ readonly ok: true } & SpawnResourceBytes)
  | {
      readonly ok: false
      readonly reason: string
      /** Set when the environment could not answer for now, so the same call can succeed later. */
      readonly temporary?: TemporaryReadFailure
    }

/** A read the environment could not serve for now: its host agent restarting, its sidecar busy, or
 *  its service at capacity. Nothing was judged about the file. */
export interface TemporaryReadFailure {
  /** The wait the environment asked for, when it named one. */
  readonly retryAfterMs?: number
}

/**
 * Where a by-path resource's bytes come from. `describe` names the source in a refusal so a
 * manager can tell which filesystem was consulted.
 */
export interface SpawnResourceReader {
  readonly describe: string
  read(path: string): Promise<SpawnResourceRead>
}

const refuse = (reason: string) => ({ ok: false as const, reason })

const outside = (requested: string, root: string, real?: string) =>
  refuse(
    `path ${requested} ${real === undefined || real === requested ? 'is' : `resolves to ${real},`} outside your workspace ${root}. ` +
      `Copy the file into ${root} and pass the copy's path`,
  )

const missing = (requested: string, root: string) =>
  refuse(
    `path ${requested} does not exist. Relative paths start at ${root}. ` +
      'Pass the absolute path of a file that exists there',
  )

const ambiguous = (requested: string, root: string, found: readonly string[]) =>
  refuse(
    `path ${requested} is not at ${root}, and more than one folder there holds it. ` +
      `Pass one of: ${found.join(', ')}`,
  )

const irregular = (requested: string) =>
  refuse(`path ${requested} is not a regular file. Pass each file in it, or one archive of it`)

const changed = (requested: string) =>
  refuse(`path ${requested} changed while it was being read. Call again`)

const tooLarge = (requested: string, size: number, binary: boolean) =>
  refuse(
    `path ${requested} is ${size} bytes; ${binary ? 'a binary file travels as base64, so it' : 'a file by path'} ` +
      `may be at most ${binary ? BINARY_MAX_BYTES : SPAWN_RESOURCE_PATH_MAX_BYTES} bytes. ` +
      'Split it (split -b 3000000) and pass each part',
  )

/** What a child receives for one file. A resource holds text, so other bytes travel as base64. */
function deliver(requested: string, bytes: Buffer, readFrom?: string): SpawnResourceRead {
  const text = bytes.toString('utf8')
  const binary = !Buffer.from(text, 'utf8').equals(bytes)
  if (bytes.length > (binary ? BINARY_MAX_BYTES : SPAWN_RESOURCE_PATH_MAX_BYTES))
    return tooLarge(requested, bytes.length, binary)
  return {
    ok: true,
    content: binary ? bytes.toString('base64') : text,
    byteLength: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...(binary ? { encoding: 'base64' as const } : {}),
    ...(readFrom === undefined ? {} : { readFrom }),
  }
}

/** The host-directory reader: a manager whose workspace is a directory this process can open. */
export function hostDirectoryReader(root: string): SpawnResourceReader {
  return {
    describe: `workspace root ${root}`,
    read: (requested) => readUnderRoot(root, requested),
  }
}

/** The part of an execution environment a by-path resource needs. */
export interface SpawnResourceEnvironment {
  readonly id: string
  read(path: string): Promise<string>
  /** Runs in the manager's workspace. Without it only text by a root-relative path is readable. */
  exec?(command: string, options?: ExecRequest): Promise<ExecResult>
}

/** Prints the workspace root, then the files `$1` names: at the root, else in one top-level folder. */
const LOCATE = `want=$1
root=$(pwd -P) || exit 1
case $want in "~/"*) want=$HOME/\${want#"~/"} ;; esac
case $want in
  /*) set -- "$want" ;;
  *) set -- "$root/$want"; [ -e "$1" ] || set -- "$root"/*/"$want" ;;
esac
printf 'root %s\\n' "$root"
for file do
  if [ -f "$file" ]; then
    printf 'file %s %s\\n' "$(wc -c < "$file" | tr -d ' ')" "$(realpath "$file")"
  elif [ -e "$file" ]; then
    printf 'other\\n'
  fi
done | head -n 9`

/** Writes `$1` as base64 to a new file in the workspace `$2` and prints that file's path. */
const ENCODE = `copy=$(mktemp "$2/.spawn-resource.XXXXXX") || exit 1
printf '%s' "$copy"
base64 < "$1" | tr -d '\\n' > "$copy"`

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const EXEC: ExecRequest = { timeoutMs: 30_000 }

const command = (script: string, ...args: string[]) =>
  ['sh -c', shellQuote(script), 'sh', ...args.map(shellQuote)].join(' ')

/**
 * The environment reader: a manager running inside a provider environment.
 *
 * The environment says where the workspace is: `exec` runs there, so its own `pwd` is the root and
 * its own `realpath` settles symlinks and `..` before anything is read. A provider's `read()` may
 * resolve a relative path from another directory, so the located absolute path is what it is given.
 * `read()` returns a string. Bytes it cannot carry are encoded by the environment into a file of
 * its workspace, read as text, and removed.
 *
 * A path naming `.sidecar` is refused whatever the provider allows: on a tangle sandbox that tree
 * holds the guest's control token (#1284).
 */
export function environmentReader(environment: SpawnResourceEnvironment): SpawnResourceReader {
  return {
    describe: `environment ${environment.id}`,
    async read(requested) {
      if (requested.length === 0) return refuse('path is empty. Pass the path of a file')
      if (/[\n\r\0]/u.test(requested))
        return refuse('path contains a line break. Rename the file and pass the new path')
      if (namesControlTree(requested)) return controlTree(requested)
      const located = await locate(environment, requested)
      if ('unlocated' in located) return readAsWritten(environment, requested, located.unlocated)
      const { root, files, other } = located
      const inRoot = files.filter((file) => file.path.startsWith(`${root}/`))
      if (inRoot.length > 1)
        return ambiguous(
          requested,
          root,
          inRoot.map((file) => file.path),
        )
      const file = inRoot[0]
      if (file === undefined) {
        const elsewhere = files[0]?.path
        if (elsewhere !== undefined) return outside(requested, root, elsewhere)
        if (other) return irregular(requested)
        const lexical = posix.resolve(root, requested)
        if (!requested.startsWith('~/') && !lexical.startsWith(`${root}/`))
          return outside(requested, root)
        // The provider may resolve relative paths from a directory above the one `exec` runs in.
        const above = isAbsolute(requested)
          ? undefined
          : await readAsWritten(environment, requested, root)
        return above?.ok === true ? above : missing(requested, root)
      }
      if (namesControlTree(file.path.slice(root.length))) return controlTree(requested)
      if (file.size === undefined)
        return refuse(`path ${requested} is not readable. Run chmod u+r on it and call again`)
      if (file.size > SPAWN_RESOURCE_PATH_MAX_BYTES) return tooLarge(requested, file.size, false)
      return readLocated(environment, requested, root, file.path, file.size)
    },
  }
}

const namesControlTree = (path: string) => path.split(/[\\/]/u).includes('.sidecar')

const controlTree = (requested: string) =>
  refuse(
    `path ${requested} names .sidecar, the environment's control tree, which no child may receive`,
  )

/** Where the environment says `requested` is, or why it cannot say. */
type Located =
  | { readonly unlocated: string }
  | {
      readonly root: string
      readonly files: ReadonlyArray<{ readonly path: string; readonly size?: number }>
      /** The path names something that is not a regular file. */
      readonly other: boolean
    }

async function locate(environment: SpawnResourceEnvironment, requested: string): Promise<Located> {
  if (environment.exec === undefined) return { unlocated: 'it runs no commands' }
  let result: ExecResult
  try {
    result = await environment.exec(command(LOCATE, requested), EXEC)
  } catch (error) {
    return { unlocated: describe(error) }
  }
  const lines = result.stdout.split('\n')
  const root = lines.find((line) => line.startsWith('root /'))?.slice('root '.length)
  if (root === undefined) return { unlocated: result.stderr.trim() || `exit ${result.exitCode}` }
  // Every path is inside `/`, so an environment that runs there has not named a workspace.
  if (root === '/') return { unlocated: 'it runs commands in /' }
  const files = new Map<string, { readonly path: string; readonly size?: number }>()
  for (const line of lines) {
    const [, size, path] = /^file (\d*) (\/.*)$/u.exec(line) ?? []
    if (path !== undefined) files.set(path, { path, ...(size ? { size: Number(size) } : {}) })
  }
  return { root, files: [...files.values()], other: lines.includes('other') }
}

async function readLocated(
  environment: SpawnResourceEnvironment,
  requested: string,
  root: string,
  path: string,
  size: number,
): Promise<SpawnResourceRead> {
  const text = await environment.read(path).catch(() => undefined)
  // A provider that decodes bytes it cannot represent leaves U+FFFD where they were.
  if (text !== undefined && !text.includes('\uFFFD') && Buffer.byteLength(text) === size)
    return deliver(requested, Buffer.from(text, 'utf8'), path)
  if (size > BINARY_MAX_BYTES) return tooLarge(requested, size, true)
  let copy: string | undefined
  try {
    const encoded = await environment.exec?.(command(ENCODE, path, root), EXEC)
    copy = encoded?.stdout.trim() || undefined
    if (encoded?.exitCode !== 0 || copy === undefined)
      return refuse(
        `path ${requested} is not text, and environment ${environment.id} could not encode it: ` +
          `${encoded?.stderr.trim() || 'no output'}. Run base64 on it yourself and pass the encoded file`,
      )
    const bytes = Buffer.from(await environment.read(copy), 'base64')
    return bytes.length === size ? deliver(requested, bytes, path) : changed(requested)
  } catch (error) {
    return readFailure(requested, error, environment.id, 'Call again')
  } finally {
    if (copy !== undefined)
      await environment.exec?.(`rm -f ${shellQuote(copy)}`, EXEC).catch(() => undefined)
  }
}

/**
 * An environment that cannot say where its workspace is: the provider resolves the path, so only a
 * relative one that cannot climb is handed to it.
 */
async function readAsWritten(
  environment: SpawnResourceEnvironment,
  requested: string,
  unlocated: string,
): Promise<SpawnResourceRead> {
  if (isAbsolute(requested) || /^~|(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(requested))
    return refuse(
      `path ${requested}: environment ${environment.id} did not say where its workspace is (${unlocated}). ` +
        'Call again, or pass the path relative to the workspace root without ~ or ..',
    )
  try {
    return deliver(requested, Buffer.from(await environment.read(requested), 'utf8'))
  } catch (error) {
    return readFailure(
      requested,
      error,
      environment.id,
      'Pass a path relative to the workspace root; run base64 on a binary file and pass the encoded file',
    )
  }
}

/** Codes Sandbox answers while a box is briefly unable to serve a request it will serve later. */
const TEMPORARY_READ_CODES: ReadonlySet<string> = new Set(['HOST_AGENT_RESTARTING', 'SIDECAR_BUSY'])

/** The temporary unavailability in `error`'s cause chain, or `undefined` for any other failure. */
export function temporaryReadFailure(error: unknown): TemporaryReadFailure | undefined {
  for (const cause of causeChain(error)) {
    try {
      const code = Reflect.get(cause, 'code')
      const status = Reflect.get(cause, 'status') ?? Reflect.get(cause, 'statusCode')
      if (
        (typeof code === 'string' && TEMPORARY_READ_CODES.has(code)) ||
        (typeof status === 'number' && UNAVAILABLE_STATUSES.has(status))
      ) {
        const wait = Reflect.get(cause, 'retryAfterMs')
        return typeof wait === 'number' && Number.isFinite(wait) && wait > 0
          ? { retryAfterMs: wait }
          : {}
      }
    } catch {
      // A cause that cannot be read is not evidence of anything.
    }
  }
  return undefined
}

/** A failed environment read: temporary when the environment said it will answer later, otherwise
 *  a refusal with what to change. */
function readFailure(
  requested: string,
  error: unknown,
  environmentId: string,
  advice: string,
): SpawnResourceRead {
  const temporary = temporaryReadFailure(error)
  const said = `path ${requested}: ${describe(error)} (read from environment ${environmentId})`
  return temporary === undefined
    ? refuse(`${said}. ${advice}`)
    : { ok: false, reason: said, temporary }
}

export interface ResolvedSpawnResourcePath {
  /** The `resources` location, e.g. `files[0].resource` or `skills[2]`. */
  readonly at: string
  /** The path as the manager wrote it. */
  readonly path: string
  readonly byteLength: number
  readonly sha256: string
  /** The absolute path the bytes came from, when the reader knows it. */
  readonly readFrom?: string
  /** Where the child finds a binary file: base64 text it was told how to restore. */
  readonly mountedAs?: string
}

/** One resource that could not be read, and the call that would work. */
export interface SpawnResourcePathIssue {
  readonly at: string
  readonly reason: string
  /** Set when the read failed only because the environment could not answer for now. */
  readonly temporary?: TemporaryReadFailure
}

export type ResolveSpawnResourcePathsResult =
  | {
      readonly ok: true
      readonly profile: unknown
      readonly resolved: readonly ResolvedSpawnResourcePath[]
    }
  | {
      readonly ok: false
      readonly at: string
      readonly reason: string
      /** Every resource refused by this call, the one above first, so one retry can fix them all. */
      readonly issues?: readonly SpawnResourcePathIssue[]
    }

interface PathInlineRef {
  readonly kind: 'inline'
  readonly name: string
  readonly path: string
}

/** An inline ref that names a path and carries no content. Anything else is left untouched so the
 *  canonical schema keeps its verdict on it. */
function pathInlineRef(value: unknown): PathInlineRef | undefined {
  if (!isRecord(value)) return undefined
  if (value.kind !== 'inline' || value.content !== undefined) return undefined
  if (typeof value.path !== 'string' || typeof value.name !== 'string') return undefined
  return { kind: 'inline', name: value.name, path: value.path }
}

/** The file under `rootReal` that `requested` names, by the rules above, or why there is none. */
async function locateUnderRoot(root: string, rootReal: string, requested: string) {
  const written = requested.startsWith('~/') ? join(homedir(), requested.slice(2)) : requested
  // A root reached through a symlink has two absolute spellings; both name the same tree.
  const candidate =
    isAbsolute(written) && inside(resolve(root), written)
      ? resolve(rootReal, relative(resolve(root), written))
      : resolve(rootReal, written)
  if (!inside(rootReal, candidate)) return outside(requested, rootReal)
  if (isAbsolute(written) || (await stat(candidate).catch(() => undefined)) !== undefined)
    return { ok: true as const, path: candidate }
  const folders = (await readdir(rootReal, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => resolve(rootReal, entry.name, written))
    .filter((path) => inside(rootReal, path))
  const found: string[] = []
  for (const path of new Set(folders))
    if ((await stat(path).catch(() => undefined))?.isFile()) found.push(path)
  if (found.length > 1) return ambiguous(requested, rootReal, found.slice(0, 8))
  return { ok: true as const, path: found[0] ?? candidate }
}

async function readUnderRoot(root: string, requested: string): Promise<SpawnResourceRead> {
  if (requested.length === 0) return refuse('path is empty. Pass the path of a file')
  const rootReal = await realpath(root).catch(() => undefined)
  if (rootReal === undefined) return refuse(`workspace root ${root} does not exist`)
  const located = await locateUnderRoot(root, rootReal, requested)
  if (!located.ok) return located
  const candidate = located.path
  // Open first, then judge the OPENED file. A containment check on a path alone can be raced: the
  // manager's workspace is live (a background process of its own can rename a directory and put a
  // symlink in its place between the check and the read), so the descriptor's identity is what the
  // verdict is about. The in-root real path must name the same inode the descriptor holds, and the
  // bytes are read from the descriptor, never from the path.
  let handle: FileHandle
  try {
    handle = await open(candidate, 'r')
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') return missing(requested, rootReal)
    return refuse(`path ${requested} ${describe(error)}`)
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) return irregular(requested)
    const real = await realpath(candidate).catch(() => undefined)
    if (real === undefined) return changed(requested)
    if (!inside(rootReal, real)) return outside(requested, rootReal, real)
    const named = await stat(real).catch(() => undefined)
    if (named === undefined || named.dev !== info.dev || named.ino !== info.ino)
      return changed(requested)
    if (info.size > SPAWN_RESOURCE_PATH_MAX_BYTES) return tooLarge(requested, info.size, false)
    return deliver(requested, await handle.readFile(), real)
  } catch (error) {
    return refuse(`path ${requested} ${describe(error)}`)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** `target` is strictly below `rootReal`; both must already be absolute. */
function inside(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target)
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)
}

function describe(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'EACCES' || code === 'EPERM')
    return 'is not readable by the runtime process. Run chmod a+r on it and call again'
  if (code === 'EISDIR') return 'is not a regular file. Pass each file in it, or one archive of it'
  return error instanceof Error ? error.message : String(error)
}

/** A mount path as a shell word that still expands `~`. */
const shellPath = (path: string) => (/^[\w@%+=:,./~-]+$/u.test(path) ? path : shellQuote(path))

/** Add the restore commands for the child's binary files to its instructions. */
function withRestores(
  profile: Record<string, unknown>,
  restores: readonly string[],
): Record<string, unknown> {
  const prompt = profile.prompt ?? {}
  if (restores.length === 0 || !isRecord(prompt)) return profile
  const instructions = Array.isArray(prompt.instructions) ? prompt.instructions : []
  const note =
    'You were given binary files as base64 text. Before you use them, run this from your workspace root:\n' +
    restores.join('\n')
  return { ...profile, prompt: { ...prompt, instructions: [...instructions, note] } }
}

/**
 * Replace every `{ kind: 'inline', name, path }` under `profile.resources` with the inline
 * resource its bytes make. Returns the profile unchanged (same reference) when nothing names a
 * path, so callers pay nothing on the common case.
 *
 * `source` is a host directory (a string, kept for the existing call sites), a
 * {@link SpawnResourceReader}, or `undefined` when the manager has neither — in which case a path
 * is refused with the reason and what to do instead.
 */
export async function resolveSpawnResourcePaths(
  profile: unknown,
  source: string | SpawnResourceReader | undefined,
): Promise<ResolveSpawnResourcePathsResult> {
  if (!isRecord(profile) || !isRecord(profile.resources)) return { ok: true, profile, resolved: [] }
  const reader = typeof source === 'string' ? hostDirectoryReader(source) : source
  const resources = profile.resources
  const resolved: ResolvedSpawnResourcePath[] = []
  const issues: SpawnResourcePathIssue[] = []
  const restores: string[] = []
  const next: Record<string, unknown> = { ...resources }

  const read = async (at: string, path: string): Promise<SpawnResourceRead> => {
    // Keep "no workspace root": consumers' failure catalogs and director prompts match that phrase,
    // and a reworded refusal would silently stop being recognised downstream.
    const bytes: SpawnResourceRead =
      (await reader?.read(path)) ??
      refuse(
        'this manager has no workspace root the coordination server may read (no host directory and ' +
          'no environment with read), so a resource by path cannot be resolved; pass content, or a ' +
          'github resource',
      )
    if (!bytes.ok) {
      issues.push({
        at,
        reason: bytes.reason,
        ...(bytes.temporary === undefined ? {} : { temporary: bytes.temporary }),
      })
    }
    return bytes
  }
  const receipt = (at: string, path: string, bytes: SpawnResourceBytes, mountedAs?: string) =>
    resolved.push({
      at,
      path,
      byteLength: bytes.byteLength,
      sha256: bytes.sha256,
      ...(bytes.readFrom === undefined ? {} : { readFrom: bytes.readFrom }),
      ...(mountedAs === undefined ? {} : { mountedAs }),
    })
  /** The resource a text slot receives; a refusal leaves the authored entry, which never runs. */
  const text = async (at: string, entry: unknown): Promise<unknown> => {
    const ref = pathInlineRef(entry)
    if (ref === undefined) return entry
    const bytes = await read(at, ref.path)
    if (!bytes.ok) return entry
    if (bytes.encoding !== undefined) {
      issues.push({
        at,
        reason: `path ${ref.path} is not UTF-8 text, and ${at.replace(/\[\d+\]$/u, '')} holds only text. Mount it under resources.files instead`,
      })
      return entry
    }
    receipt(at, ref.path, bytes)
    return { kind: 'inline', name: ref.name, content: bytes.content }
  }

  for (const list of ['tools', 'skills', 'agents'] as const) {
    const entries = resources[list]
    if (!Array.isArray(entries)) continue
    const out: unknown[] = []
    for (const [index, entry] of entries.entries()) out.push(await text(`${list}[${index}]`, entry))
    next[list] = out
  }
  if (Array.isArray(resources.files)) {
    const taken = new Set(
      resources.files.map((mount) => (isRecord(mount) ? mount.path : undefined)),
    )
    const out: unknown[] = []
    for (const [index, mount] of resources.files.entries()) {
      const ref = isRecord(mount) ? pathInlineRef(mount.resource) : undefined
      const at = `files[${index}].resource`
      const bytes = ref === undefined ? undefined : await read(at, ref.path)
      if (ref === undefined || !isRecord(mount) || bytes === undefined || !bytes.ok) {
        out.push(mount)
        continue
      }
      const resource = { kind: 'inline', name: ref.name, content: bytes.content }
      if (bytes.encoding === undefined || typeof mount.path !== 'string') {
        receipt(at, ref.path, bytes)
        out.push({ ...mount, resource })
        continue
      }
      let mountedAs = `${mount.path}.b64`
      while (taken.has(mountedAs)) mountedAs += '.b64'
      taken.add(mountedAs)
      const { executable, ...rest } = mount
      const target = shellPath(mount.path)
      restores.push(
        `base64 -d ${shellPath(mountedAs)} > ${target}${executable === true ? ` && chmod +x ${target}` : ''}`,
      )
      receipt(at, ref.path, bytes, mountedAs)
      out.push({ ...rest, path: mountedAs, resource })
    }
    next.files = out
  }
  if (pathInlineRef(resources.instructions) !== undefined)
    next.instructions = await text('instructions', resources.instructions)

  const first = issues[0]
  if (first !== undefined) return { ok: false, ...first, issues }
  if (resolved.length === 0) return { ok: true, profile, resolved }
  return { ok: true, profile: withRestores({ ...profile, resources: next }, restores), resolved }
}
