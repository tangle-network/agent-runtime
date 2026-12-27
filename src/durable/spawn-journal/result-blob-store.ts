import { readSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import {
  assertNoSymlinkDescendant,
  publishExclusiveDurablePiecesAsync,
} from '../../runtime/supervise/durable-file'
import { detachedCopy } from '../../runtime/supervise/snapshot'
import type { ResultBlobStore } from '../../runtime/supervise/types'
import { parseJsonInSlices } from '../json-in-slices'
import { isNoEntError } from '../jsonl-file'
import {
  assertContentAddress,
  encodeDetachedResultBlob,
  writeDetachedResultBlob,
} from '../result-blob-codec'
import { captureRunWriteContext } from '../run-fence'
import {
  createStoredListWriter,
  hasUnplacedList,
  listsAreReadFrom,
  ParsedItems,
  readListsFrom,
  type StoredListWriter,
} from '../stored-list'

/**
 * FS `ResultBlobStore`. One JSON file per artifact under `dir`, named by a
 * filesystem-safe encoding of the `outRef` (`sha256:<hex>` → `sha256-<hex>.json`).
 * `put` fsyncs so a crash between writes never loses an acknowledged blob. Both directions work
 * in pieces, so an artifact may be longer than the longest string JavaScript can hold. A list from
 * `openList`, and the events or spans of a large artifact, stay on disk and read as an array.
 *
 * @stable
 */
export class FileResultBlobStore implements ResultBlobStore {
  private readonly writeContext = captureRunWriteContext()

  constructor(private readonly dir: string) {}

  async put(outRef: string, artifact: unknown): Promise<void> {
    return this.writeContext(async () => {
      const detached = detachedCopy(artifact, 'result blob')
      const filePath = this.blobPath(outRef)
      assertNoSymlinkDescendant(this.dir, filePath, 'result blob')
      const fs = await import('node:fs/promises')
      await fs.mkdir(this.dir, { recursive: true })
      assertNoSymlinkDescendant(this.dir, filePath, 'result blob')
      const published =
        !(await exists(filePath)) &&
        (await publishExclusiveDurablePiecesAsync(
          filePath,
          (write) => writeDetachedResultBlob(outRef, detached, write),
          { mode: 0o600 },
        ))
      if (!published) {
        // The ref names what is on disk: `get` proves that, and a turn is stored under one ref twice.
        await assertContentAddress(outRef, detached)
        if (listsAreReadFrom(filePath, detached)) return
        await this.get(outRef)
      }
      readListsFrom(filePath, detached)
    })
  }

  openList<T>(): StoredListWriter<T> {
    return createStoredListWriter<T>(this.dir)
  }

  async get(outRef: string): Promise<unknown | undefined> {
    const filePath = this.blobPath(outRef)
    assertNoSymlinkDescendant(this.dir, filePath, 'result blob')
    const fs = await import('node:fs/promises')
    const { constants } = await import('node:fs')
    let artifact: unknown
    try {
      const handle = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const file = await handle.stat()
        if (!file.isFile()) throw new Error('result blob must be a regular file')
        artifact = await parseJsonInSlices(
          fileText(handle.fd),
          file.size < LISTED_BYTES
            ? undefined
            : (field) => (LISTED_FIELDS.has(field) ? new ParsedItems() : undefined),
        )
        readListsFrom(filePath, artifact)
        // Text no store here wrote: its items are not where their own text would put them.
        if (hasUnplacedList(artifact)) artifact = await parseJsonInSlices(fileText(handle.fd))
      } finally {
        await handle.close()
      }
    } catch (err) {
      if (isNoEntError(err)) return undefined
      throw err
    }
    await assertContentAddress(outRef, artifact)
    return artifact
  }

  private blobPath(outRef: string): string {
    if (!/^sha256:[0-9a-f]{64}$/.test(outRef))
      throw new Error('invalid result blob content address')
    return `${this.dir}/${outRef.replace(/:/g, '-')}.json`
  }
}

/** Remove what a process that died while storing a result left half written. Only for the holder of the
 *  run's lock: no other process is then writing here. A large turn leaves more than a gigabyte. */
export async function removeUnpublishedBlobs(dir: string): Promise<void> {
  const { readdir, rm } = await import('node:fs/promises')
  const names = await readdir(dir).catch((error: unknown) => {
    if (isNoEntError(error)) return []
    throw error
  })
  for (const name of names) if (name.endsWith('.tmp')) await rm(`${dir}/${name}`, { force: true })
}

async function exists(path: string): Promise<boolean> {
  const { lstat } = await import('node:fs/promises')
  return lstat(path).then(
    () => true,
    (error: unknown) => {
      if (isNoEntError(error)) return false
      throw error
    },
  )
}

const READ_BYTES = 1024 * 1024

/** What a turn streamed, in an artifact at least this large, is read from its file and not held. An
 *  agent's own output is an ordinary array, which its reader may change. */
const LISTED_FIELDS: ReadonlySet<string> = new Set(['events', 'spans'])
const LISTED_BYTES = 1024 * 1024

/** An open file's text, one bounded piece at a time. */
function* fileText(fd: number): Generator<string> {
  const decoder = new StringDecoder('utf8')
  const buffer = Buffer.allocUnsafe(READ_BYTES)
  let at = 0
  for (let read = readSync(fd, buffer, 0, READ_BYTES, at); read > 0; ) {
    yield decoder.write(buffer.subarray(0, read))
    at += read
    read = readSync(fd, buffer, 0, READ_BYTES, at)
  }
  yield decoder.end()
}

export function encodeResultBlob(outRef: string, artifact: unknown) {
  return encodeDetachedResultBlob(outRef, detachedCopy(artifact, 'result blob'))
}
