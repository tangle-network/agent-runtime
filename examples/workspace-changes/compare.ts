/** Compare two authorized captures of the same workspace without opening any path in a manifest. */
import { readFile } from 'node:fs/promises'
import {
  agentCandidateMemoryReceiptSchema,
  agentCandidateWorkspaceManifestMaterialSchema,
  agentCandidateWorkspaceSnapshotEvidenceSchema,
  candidateWorkspaceSymlinkMode,
  canonicalCandidateBytes,
  sha256Bytes,
} from '@tangle-network/agent-interface'
import { captureAgentCandidateWorkspace } from '@tangle-network/agent-runtime/candidate-execution'

class ComparisonError extends Error {}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path)))
}

function snapshot(value: unknown) {
  const result = agentCandidateWorkspaceSnapshotEvidenceSchema.safeParse(value)
  if (!result.success) throw new ComparisonError('Expected a complete workspace snapshot')
  const { manifest, material, digest } = result.data
  const bytes = canonicalCandidateBytes(material)
  if (
    sha256Bytes(bytes) !== digest ||
    manifest.byteLength !== bytes.byteLength ||
    ('content' in manifest && !Buffer.from(manifest.content, 'base64').equals(bytes))
  ) {
    throw new ComparisonError('Workspace manifest does not match its recorded digest')
  }
  return result.data
}

type Fingerprint = { sha256: string; byteLength: number; mode?: number }

function inventory(value: unknown) {
  const { digest, material } = snapshot(value)
  const files = new Map<string, Fingerprint>()
  for (const { path, ...file } of material.files) files.set(path, file)
  return { digest, files }
}

// A run can span several boxes. Require a single workspace and an unambiguous starting point.
function mounts(value: unknown) {
  if (!Array.isArray(value) || !value.length) throw new ComparisonError('Expected recorded mounts')
  // Validate the same paths as the final inventory. Mounts have no mode, so use a regular
  // file for validation only and discard its mode before comparing or printing anything.
  const entries = value.map((entry) => ({
    path: typeof entry?.path === 'string' ? entry.path.replace(/^\.\//, '') : '',
    sha256: typeof entry?.sha256 === 'string' ? `sha256:${entry.sha256.toLowerCase()}` : '',
    byteLength: entry?.bytes,
    mode: 0,
  }))
  const checked = agentCandidateWorkspaceManifestMaterialSchema.safeParse({
    kind: 'agent-candidate-workspace-manifest',
    files: entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  })
  if (!checked.success) {
    throw new ComparisonError('Use one mount per relative path with its size and hash')
  }
  const files = new Map<string, Fingerprint>()
  for (const { path, sha256, byteLength } of checked.data.files) {
    files.set(path, { sha256, byteLength })
  }
  return { digest: null, files }
}

async function readPair(mode: string, start: string, end: string) {
  if (mode === '--directories') {
    const before = inventory((await captureAgentCandidateWorkspace(start)).snapshot)
    const after = inventory((await captureAgentCandidateWorkspace(end)).snapshot)
    return { before, after }
  }
  const first = await readJson(start)
  const before = mode === '--mounts' ? mounts(first) : inventory(first)
  const last = await readJson(end)
  const receipt = agentCandidateMemoryReceiptSchema.safeParse(last)
  if (!receipt.success) return { before, after: inventory(last) }
  if (receipt.data.mode !== 'isolated') throw new ComparisonError('Memory was disabled')
  if (receipt.data.beforeStateDigest !== before.digest) {
    throw new ComparisonError('Memory receipt belongs to a different starting state')
  }
  return { before, after: inventory(receipt.data.afterState) }
}

async function main(args: string[]) {
  const mode = args[0]?.startsWith('--') ? args.shift() : ''
  const [start, end] = args
  const supported = mode === '' || mode === '--directories' || mode === '--mounts'
  if (!start || !end || args.length !== 2 || !supported) {
    throw new ComparisonError('Usage: compare.ts [--directories | --mounts] BEFORE AFTER')
  }
  const { before, after } = await readPair(mode, start, end)
  const paths = new Set(before.files.keys())
  // Mounts only describe supplied resources. A different path may have existed in the image.
  if (mode !== '--mounts') {
    for (const path of after.files.keys()) paths.add(path)
  }

  const changes = []
  for (const path of [...paths].sort()) {
    const from = before.files.get(path)
    const to = after.files.get(path)
    if (mode === '--mounts' && to?.mode === candidateWorkspaceSymlinkMode) {
      changes.push({ path, status: 'link-at-settlement', from, to })
      continue
    }
    if (from && to && from.sha256 === to.sha256 && from.byteLength === to.byteLength) {
      if (from.mode === undefined || from.mode === to.mode) continue
    }
    const status = !from ? 'only-after' : !to ? 'only-before' : 'modified'
    changes.push({ path, status, from: from ?? null, to: to ?? null })
  }
  console.log(
    JSON.stringify({
      scope: mode === '--mounts' ? 'recorded mounts' : 'workspace inventories',
      before: before.digest,
      after: after.digest,
      compared: paths.size,
      unchanged: paths.size - changes.length,
      changes,
    }),
  )
}

main(process.argv.slice(2)).catch((error) => {
  // Parsing errors can quote private input. A failed directory read may contain link targets.
  console.error(
    error instanceof ComparisonError
      ? error.message
      : 'Cannot read both inputs. Check the captures, formats and workspace limits.',
  )
  process.exitCode = 1
})
