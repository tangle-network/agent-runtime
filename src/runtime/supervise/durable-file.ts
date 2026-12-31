/**
 * Small filesystem durability primitives for Runtime-owned state.
 *
 * Callers must validate their path and parent directory before invoking these functions.
 * The exclusive writer protects a no-clobber publication race; the atomic writer replaces one
 * state file after its temporary contents reach stable storage.
 *
 * @internal
 */

import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  type BigIntStats,
  closeSync,
  existsSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { runFenced, runFencedAsync } from '../../durable/durable-writer'
import { fenceRunWrite } from '../../durable/run-fence'

interface DurableFileOptions {
  readonly mode?: number
}

/**
 * File content, or content computed from the new file's own stat when it must name the file's
 * inode (a lock record that later proves it was written for this very file).
 */
type DurableFileContent = string | ((file: BigIntStats) => string)

/**
 * Publish a new file without replacing a concurrent winner. The published entry is a hard link
 * of the temporary file, so a content function sees the published file's inode.
 */
export function publishExclusiveDurableFile(
  filePath: string,
  content: DurableFileContent,
  options: DurableFileOptions = {},
): boolean {
  // Content computed from the new file's own stat cannot cross a thread; its one caller, run-lock
  // acquisition, already runs on the durable writer.
  return typeof content === 'string'
    ? runFenced('publishExclusiveDurableFile', publishExclusiveFenced, filePath, content, options)
    : publishExclusiveFenced(filePath, content, options)
}

/**
 * `publishExclusiveDurableFile` without blocking the calling thread on the disk: a claimed write
 * runs on the durable writer, an unclaimed one inline as its caller's own single write.
 */
export function publishExclusiveDurableFileAsync(
  filePath: string,
  content: string,
  options: DurableFileOptions = {},
): Promise<boolean> {
  return runFencedAsync(
    'publishExclusiveDurableFile',
    publishExclusiveFenced,
    filePath,
    content,
    options,
  )
}

/** Characters gathered before one staged append, so a large file costs hundreds of writes, not one
 * per piece, and never one string of the whole. */
const STAGED_APPEND_CHARS = 4 * 1024 * 1024

/**
 * `publishExclusiveDurableFileAsync` for content too large to hold as one string: `produce` hands
 * it over in pieces, which reach a temporary file as they come. The finished file is published
 * under the same no-clobber link, and a failed one is removed.
 */
export async function publishExclusiveDurablePiecesAsync(
  filePath: string,
  produce: (write: (piece: string) => Promise<void> | undefined) => Promise<void>,
  options: DurableFileOptions = {},
): Promise<boolean> {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`
  let batch: string[] = []
  let chars = 0
  const flush = (): Promise<void> => {
    const text = batch.join('')
    batch = []
    chars = 0
    return runFencedAsync('appendStagedFile', appendStagedFenced, temporaryPath, text, options)
  }
  try {
    await produce((piece) => {
      batch.push(piece)
      chars += piece.length
      return chars >= STAGED_APPEND_CHARS ? flush() : undefined
    })
    await flush()
    return await runFencedAsync('publishStagedFile', publishStagedFenced, temporaryPath, filePath)
  } catch (error) {
    // The failure that stopped the write is the one to report.
    await removeRunFileAsync(temporaryPath).catch(() => {})
    throw error
  }
}

/** Remove a file only the run's holder may take away, under the run's fence. */
export function removeRunFileAsync(filePath: string): Promise<void> {
  return runFencedAsync('removeStagedFile', removeStagedFenced, filePath)
}

/** The fenced staged append the durable writer runs. @internal */
export function appendStagedFenced(
  temporaryPath: string,
  text: string,
  options: DurableFileOptions = {},
): void {
  fenceRunWrite(() => {
    const flags =
      fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW
    const fd = openSync(temporaryPath, flags, options.mode ?? 0o666)
    try {
      writeFileSync(fd, text, 'utf8')
    } finally {
      closeSync(fd)
    }
  })
}

/** The fenced publication of a staged file the durable writer runs. @internal */
export function publishStagedFenced(temporaryPath: string, filePath: string): boolean {
  return fenceRunWrite(() => {
    syncDurableFile(temporaryPath)
    const published = linkExclusive(temporaryPath, filePath)
    unlinkSync(temporaryPath)
    return published
  })
}

/** The fenced removal the durable writer runs. @internal */
export function removeStagedFenced(temporaryPath: string): void {
  fenceRunWrite(() => rmSync(temporaryPath, { force: true }))
}

/** Link a finished temporary file to its name, or report that another writer's file holds it. */
function linkExclusive(temporaryPath: string, filePath: string): boolean {
  try {
    linkSync(temporaryPath, filePath)
  } catch (error) {
    if (!isAlreadyExistsError(error)) throw error
    return false
  }
  syncDurableDirectory(dirname(filePath))
  return true
}

/** The fenced exclusive publication the durable writer runs. @internal */
export function publishExclusiveFenced(
  filePath: string,
  content: DurableFileContent,
  options: DurableFileOptions = {},
): boolean {
  return fenceRunWrite(() => publishExclusiveDurableFileUnchecked(filePath, content, options))
}

function publishExclusiveDurableFileUnchecked(
  filePath: string,
  content: DurableFileContent,
  options: DurableFileOptions = {},
): boolean {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`
  let operationFailed = false
  let operationError: unknown
  let published = false
  try {
    writeExclusiveDurableFile(temporaryPath, content, options)
    published = linkExclusive(temporaryPath, filePath)
  } catch (error) {
    operationFailed = true
    operationError = error
  }
  let cleanupError: unknown
  try {
    unlinkSync(temporaryPath)
  } catch (error) {
    if (!isNoEntryError(error)) cleanupError = error
  }
  if (operationFailed) throw operationError
  if (cleanupError !== undefined) throw cleanupError
  return published
}

/** Fsync a directory after publishing a durable file entry. */
export function syncDurableDirectory(directoryPath: string): void {
  const fd = openSync(directoryPath, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Fsync one durable file after its contents reach stable storage. */
function syncDurableFile(filePath: string, exactMode?: number): void {
  const fd = openSync(filePath, 'r')
  try {
    if (exactMode !== undefined && process.platform !== 'win32') fchmodSync(fd, exactMode)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Append whole lines to a run file under the fence, creating `directory` first when given. Each
 * line is one O_APPEND write (well under PIPE_BUF), so concurrent writers never interleave; there
 * is no fsync, as for the observability logs that use it.
 */
export function appendRunLines(
  filePath: string,
  lines: readonly string[],
  options: { readonly directory?: string; readonly mode?: number } = {},
): void {
  runFenced('appendRunLines', appendRunLinesFenced, filePath, lines, options)
}

/** The fenced line append the durable writer runs. @internal */
export function appendRunLinesFenced(
  filePath: string,
  lines: readonly string[],
  options: { readonly directory?: string; readonly mode?: number } = {},
): void {
  fenceRunWrite(() => {
    if (options.directory !== undefined) mkdirSync(options.directory, { recursive: true })
    const fd = openSync(filePath, 'a', options.mode ?? 0o666)
    try {
      for (const line of lines) appendFileSync(fd, line)
    } finally {
      closeSync(fd)
    }
  })
}

/** Append one record with O_APPEND, then fsync the file and containing directory. */
export function appendDurableFile(
  filePath: string,
  content: string,
  options: DurableFileOptions = {},
): void {
  runFenced('appendDurableFile', appendDurableFenced, filePath, content, options)
}

/** The fenced durable append the durable writer runs. @internal */
export function appendDurableFenced(
  filePath: string,
  content: string,
  options: DurableFileOptions = {},
): void {
  fenceRunWrite(() => appendDurableFileUnchecked(filePath, content, options))
}

function appendDurableFileUnchecked(
  filePath: string,
  content: string,
  options: DurableFileOptions = {},
): void {
  const flags =
    fsConstants.O_APPEND |
    fsConstants.O_CREAT |
    fsConstants.O_WRONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  const fd = openSync(filePath, flags, options.mode ?? 0o600)
  try {
    if (process.platform !== 'win32') fchmodSync(fd, options.mode ?? 0o600)
    const expectedBytes = Buffer.byteLength(content, 'utf8')
    const writtenBytes = writeSync(fd, content, undefined, 'utf8')
    if (writtenBytes !== expectedBytes) {
      throw new Error(
        `durable append wrote ${writtenBytes} of ${expectedBytes} bytes to '${filePath}'`,
      )
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  syncDurableDirectory(dirname(filePath))
}

/**
 * The setting naming the directories a run root may link into, as a path-delimiter list. A host
 * that keeps a live run on another disk (disco places it on the root NVMe and leaves one link at
 * the run root) names that placement directory here. Unset or empty, every linked run root is
 * refused, as before.
 */
export const LINKED_RUN_ROOTS_SETTING = 'AGENT_RUNTIME_LINKED_RUN_ROOTS'

/**
 * Where a run root that is itself a symbolic link really lives, when the link points directly
 * into a configured placement directory; undefined when it does not.
 */
function linkedRunRootTarget(base: string): string | undefined {
  const placements = (process.env[LINKED_RUN_ROOTS_SETTING] ?? '')
    .split(delimiter)
    .filter((entry) => entry.trim() !== '')
  if (placements.length === 0) return undefined
  const target = realpathSync(base)
  return placements.some((placement) => {
    try {
      return dirname(target) === realpathSync(placement)
    } catch {
      return false
    }
  })
    ? target
    : undefined
}

/**
 * Reject a path that escapes its run directory or traverses a symbolic link. The run root itself
 * may be one link into a directory named by {@link LINKED_RUN_ROOTS_SETTING}; every link below it
 * is still refused.
 */
export function assertNoSymlinkDescendant(root: string, target: string, label = 'path'): void {
  const base = resolve(root)
  const exact = resolve(target)
  const rel = relative(base, exact)
  if (rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
    throw new Error(`${label} path escapes its run directory`)
  }
  let current = base
  if (existsSync(base) && lstatSync(base).isSymbolicLink()) {
    const placed = linkedRunRootTarget(base)
    if (placed === undefined) throw new Error(`${label} path contains a symbolic link: ${base}`)
    current = placed
  }
  for (const part of rel.split(/[\\/]/u).filter(Boolean)) {
    current = join(current, part)
    if (!existsSync(current)) continue
    if (lstatSync(current).isSymbolicLink()) {
      throw new Error(`${label} path contains a symbolic link: ${current}`)
    }
  }
}

/** Write, fsync, atomically replace, and fsync one Runtime-owned state file.
 * preserveMode retains ordinary access permissions despite the current umask; a new
 * file keeps normal creation semantics. Callers still own path validation and write exclusion. */
export function writeAtomicDurableFile(
  filePath: string,
  content: DurableFileContent,
  options: DurableFileOptions & { readonly preserveMode?: boolean } = {},
): void {
  if (typeof content === 'string')
    runFenced('writeAtomicDurableFile', writeAtomicFenced, filePath, content, options)
  else writeAtomicFenced(filePath, content, options)
}

/** `writeAtomicDurableFile` off the calling thread when the write is claimed. */
export function writeAtomicDurableFileAsync(
  filePath: string,
  content: string,
  options: DurableFileOptions & { readonly preserveMode?: boolean } = {},
): Promise<void> {
  return runFencedAsync('writeAtomicDurableFile', writeAtomicFenced, filePath, content, options)
}

/** The fenced atomic replacement the durable writer runs. @internal */
export function writeAtomicFenced(
  filePath: string,
  content: DurableFileContent,
  options: DurableFileOptions & { readonly preserveMode?: boolean } = {},
): void {
  fenceRunWrite(() => writeAtomicDurableFileUnchecked(filePath, content, options))
}

function writeAtomicDurableFileUnchecked(
  filePath: string,
  content: DurableFileContent,
  options: DurableFileOptions & { readonly preserveMode?: boolean } = {},
): void {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`
  let operationFailed = false
  let operationError: unknown
  try {
    let mode = options.mode
    let exactMode = false
    if (options.preserveMode) {
      try {
        mode = statSync(filePath).mode & 0o777
        exactMode = true
      } catch (error) {
        if (!isNoEntryError(error)) throw error
      }
    }
    writeExclusiveDurableFile(temporaryPath, content, { mode }, exactMode)
    renameSync(temporaryPath, filePath)
    syncDurableDirectory(dirname(filePath))
  } catch (error) {
    operationFailed = true
    operationError = error
  }
  let cleanupError: unknown
  try {
    unlinkSync(temporaryPath)
  } catch (error) {
    if (!isNoEntryError(error)) cleanupError = error
    // A successful rename removes the temporary directory entry.
  }
  if (operationFailed) throw operationError
  if (cleanupError !== undefined) throw cleanupError
}

function writeExclusiveDurableFile(
  filePath: string,
  content: DurableFileContent,
  options: DurableFileOptions,
  exactMode = false,
): void {
  const fd = openSync(filePath, 'wx', options.mode ?? 0o666)
  try {
    const text = typeof content === 'string' ? content : content(fstatSync(fd, { bigint: true }))
    writeFileSync(fd, text, 'utf8')
  } finally {
    closeSync(fd)
  }
  syncDurableFile(filePath, exactMode ? options.mode : undefined)
}

function isAlreadyExistsError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'EEXIST'
  )
}

function isNoEntryError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  )
}
