import { link, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { dirname, join, posix, relative, sep } from 'node:path'
import type { SandboxInstance } from '@tangle-network/sandbox'

// Target the size of a batch before compression. Allow room for tar metadata, gzip and
// multipart framing on the proxied route. Larger members use the SDK's negotiated file parts.
const ARCHIVE_BATCH_BYTES = 512 * 1024

type Transfer = Pick<SandboxInstance['fs'], 'upload' | 'uploadDir'>

/** Deliver only the checker's private regular-file staging tree. The caller verifies the complete
 * captured manifest inside its fresh box before executing the checker. */
export async function uploadIsolatedCheckTree(fs: Transfer, staging: string, remote: string) {
  const batches: string[][] = []
  const large: { path: string; mode: number }[] = []
  let batch: string[] = []
  let bytes = 0
  let dirs = new Set<string>()
  for (const entry of await readdir(staging, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    if (!entry.isFile()) throw new Error('Checker transfer requires captured regular files')
    const path = relative(staging, join(entry.parentPath, entry.name))
    const { size, mode } = await lstat(join(staging, path))
    const ancestors: string[] = []
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) ancestors.push(dir)
    const fileBytes = archiveHeaderBytes(path) + 512 * Math.ceil(size / 512)
    const weight = (seen: Set<string>) =>
      ancestors.reduce((n, dir) => n + (seen.has(dir) ? 0 : archiveHeaderBytes(dir)), fileBytes)
    const standaloneBytes = weight(new Set())
    if (standaloneBytes > ARCHIVE_BATCH_BYTES) {
      large.push({ path, mode: mode & 0o777 })
      continue
    }
    const addedBytes = weight(dirs)
    if (bytes + addedBytes > ARCHIVE_BATCH_BYTES) {
      batches.push(batch)
      batch = []
      bytes = standaloneBytes
      dirs = new Set(ancestors)
    } else {
      bytes += addedBytes
      for (const dir of ancestors) dirs.add(dir)
    }
    batch.push(path)
  }
  if (batch.length) batches.push(batch)
  if (!large.length && batches.length <= 1) {
    await fs.uploadDir(staging, remote)
    return
  }
  for (const paths of batches) {
    // Create siblings on the same filesystem. Hard links preserve the captured bytes and modes.
    const root = await mkdtemp(join(dirname(staging), 'check-upload-'))
    try {
      for (const path of paths) {
        const target = join(root, path)
        await mkdir(dirname(target), { recursive: true })
        await link(join(staging, path), target)
      }
      await fs.uploadDir(root, remote)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
  for (const { path, mode } of large) {
    const destination = posix.join(remote, ...path.split(sep))
    await fs.upload(join(staging, path), destination, { permissions: mode })
  }
}

function archiveHeaderBytes(path: string) {
  // Include './', a directory slash and the NUL for an extended long-name record.
  const length = Buffer.byteLength(path) + 4
  return length <= 100 ? 512 : 1024 + 512 * Math.ceil(length / 512)
}
