import { readlink, realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep, win32 } from 'node:path'
import { candidateWorkspaceSymlinkMode } from '@tangle-network/agent-interface'
import { hasControlCharacter } from '../path-control-characters'

export const DEFAULT_WORKSPACE_PATH_BYTES = 4_096

interface WorkspaceEntry {
  path: string
  mode: number
  bytes: Uint8Array
}

/** Link targets are data. Validate the literal bytes before asking the OS to resolve a link. */
export function workspaceSymlinkTarget(path: string, bytes: Uint8Array): string {
  if (bytes.byteLength > DEFAULT_WORKSPACE_PATH_BYTES) {
    throw new Error(`workspace symlink target exceeds the path bound: ${path}`)
  }
  const input = Buffer.from(bytes)
  const target = input.toString('utf8')
  if (
    !target ||
    !Buffer.from(target).equals(input) ||
    target.includes('\\') ||
    hasControlCharacter(target)
  ) {
    throw new Error(`workspace contains an invalid symlink target: ${path}`)
  }
  if (isAbsolute(target) || win32.isAbsolute(target)) {
    throw new Error(`workspace contains an absolute symlink: ${path}`)
  }
  return target
}

/** Resolve through the manifest itself so a signed archive cannot reference any other tree. */
export function assertWorkspaceSymlinks(files: readonly WorkspaceEntry[]): void {
  const links = files.filter((file) => file.mode === candidateWorkspaceSymlinkMode)
  if (links.length === 0) return
  const entries = new Map(files.map((file) => [file.path, file]))
  const directories = new Set<string>([''])
  for (const { path } of files) {
    const segments = path.split('/')
    segments.pop()
    let directory = ''
    for (const part of segments) {
      directory = directory ? `${directory}/${part}` : part
      directories.add(directory)
    }
  }

  const resolveLink = (file: WorkspaceEntry, pending: Set<string>): string => {
    if (pending.has(file.path)) throw new Error(`workspace contains a cyclic symlink: ${file.path}`)
    pending.add(file.path)
    try {
      const segments = file.path.split('/')
      segments.pop()
      for (const part of workspaceSymlinkTarget(file.path, file.bytes).split('/')) {
        if (!directories.has(segments.join('/'))) {
          throw new Error(`workspace contains an unresolved symlink: ${file.path}`)
        }
        if (part === '' || part === '.') continue
        if (part === '..') {
          if (segments.pop() === undefined) {
            throw new Error(`workspace contains a symlink that escapes its tree: ${file.path}`)
          }
          continue
        }
        segments.push(part)
        if (reservedWorkspacePath(segments)) {
          throw new Error(`workspace symlink names a reserved path: ${file.path}`)
        }
        const entry = entries.get(segments.join('/'))
        if (entry?.mode === candidateWorkspaceSymlinkMode) {
          segments.splice(0, segments.length, ...resolveLink(entry, pending).split('/'))
        }
      }
      const resolved = segments.join('/')
      if (!resolved || (!entries.has(resolved) && !directories.has(resolved))) {
        throw new Error(`workspace contains an unresolved symlink: ${file.path}`)
      }
      return resolved
    } finally {
      pending.delete(file.path)
    }
  }
  for (const file of links) resolveLink(file, new Set())
}

/** Hash the link itself and establish physical confinement without reading its destination. */
export async function readWorkspaceSymlink(
  root: string,
  absolute: string,
  path: string,
): Promise<Buffer> {
  const bytes = await readlink(absolute, { encoding: 'buffer' })
  workspaceSymlinkTarget(path, bytes)
  const target = await realpath(absolute).catch(() => {
    throw new Error(`workspace contains an unresolved symlink: ${path}`)
  })
  const local = relative(root, target)
  if (local === '' || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) {
    throw new Error(`workspace contains a symlink that resolves outside its tree: ${path}`)
  }
  if (reservedWorkspacePath(local.split(sep))) {
    throw new Error(`workspace symlink names a reserved path: ${path}`)
  }
  return bytes
}

function reservedWorkspacePath(path: readonly string[]): boolean {
  return (
    ['.git', '.sidecar'].includes(path[0]?.toLowerCase() ?? '') ||
    path.some((part) => part.toLowerCase() === '.agent-home')
  )
}
