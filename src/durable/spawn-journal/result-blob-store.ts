import {
  assertNoSymlinkDescendant,
  publishExclusiveDurableFileAsync,
} from '../../runtime/supervise/durable-file'
import { detachedCopy } from '../../runtime/supervise/snapshot'
import type { ResultBlobStore } from '../../runtime/supervise/types'
import { isNoEntError } from '../jsonl-file'
import { assertContentAddress, encodeDetachedResultBlob } from '../result-blob-codec'
import { captureRunWriteContext } from '../run-fence'

/**
 * FS `ResultBlobStore`. One JSON file per artifact under `dir`, named by a
 * filesystem-safe encoding of the `outRef` (`sha256:<hex>` → `sha256-<hex>.json`).
 * `put` fsyncs so a crash between writes never loses an acknowledged blob.
 *
 * @stable
 */
export class FileResultBlobStore implements ResultBlobStore {
  private readonly writeContext = captureRunWriteContext()

  constructor(private readonly dir: string) {}

  async put(outRef: string, artifact: unknown): Promise<void> {
    return this.writeContext(async () => {
      const { parts } = await encodeResultBlob(outRef, artifact)
      const text = parts.join('')
      const filePath = this.blobPath(outRef)
      assertNoSymlinkDescendant(this.dir, filePath, 'result blob')
      const fs = await import('node:fs/promises')
      await fs.mkdir(this.dir, { recursive: true })
      assertNoSymlinkDescendant(this.dir, filePath, 'result blob')
      if (!(await publishExclusiveDurableFileAsync(filePath, text, { mode: 0o600 }))) {
        const existing = await this.get(outRef)
        await assertContentAddress(outRef, existing)
      }
    })
  }

  async get(outRef: string): Promise<unknown | undefined> {
    const filePath = this.blobPath(outRef)
    assertNoSymlinkDescendant(this.dir, filePath, 'result blob')
    const fs = await import('node:fs/promises')
    const { constants } = await import('node:fs')
    let text: string
    try {
      const handle = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        if (!(await handle.stat()).isFile()) throw new Error('result blob must be a regular file')
        text = await handle.readFile('utf8')
      } finally {
        await handle.close()
      }
    } catch (err) {
      if (isNoEntError(err)) return undefined
      throw err
    }
    const artifact: unknown = JSON.parse(text)
    await assertContentAddress(outRef, artifact)
    return artifact
  }

  private blobPath(outRef: string): string {
    if (!/^sha256:[0-9a-f]{64}$/.test(outRef))
      throw new Error('invalid result blob content address')
    return `${this.dir}/${outRef.replace(/:/g, '-')}.json`
  }
}

export function encodeResultBlob(outRef: string, artifact: unknown) {
  return encodeDetachedResultBlob(outRef, detachedCopy(artifact, 'result blob'))
}
