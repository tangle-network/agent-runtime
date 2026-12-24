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

/**
 * FS `ResultBlobStore`. One JSON file per artifact under `dir`, named by a
 * filesystem-safe encoding of the `outRef` (`sha256:<hex>` → `sha256-<hex>.json`).
 * `put` fsyncs so a crash between writes never loses an acknowledged blob. Both directions work
 * in pieces, so an artifact may be longer than the longest string JavaScript can hold.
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
      if (published) return
      // The ref names what is on disk: `get` proves that, and a turn is stored under one ref twice.
      await assertContentAddress(outRef, detached)
      await this.get(outRef)
    })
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
        if (!(await handle.stat()).isFile()) throw new Error('result blob must be a regular file')
        artifact = await parseJsonInSlices(fileText(handle.fd))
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

/** An open file's text, one bounded piece at a time. */
function* fileText(fd: number): Generator<string> {
  const decoder = new StringDecoder('utf8')
  const buffer = Buffer.allocUnsafe(READ_BYTES)
  for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer))
    yield decoder.write(buffer.subarray(0, read))
  yield decoder.end()
}

export function encodeResultBlob(outRef: string, artifact: unknown) {
  return encodeDetachedResultBlob(outRef, detachedCopy(artifact, 'result blob'))
}
