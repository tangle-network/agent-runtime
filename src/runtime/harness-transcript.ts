/**
 * Persist a harness transcript receipt beside the supervisor tool trace.
 * Provider workspace retention supplies an attributed descriptor whose bytes stay in the
 * original verified archive. Environments without retention use the bounded read/exec
 * fallback below. Neither path embeds transcript content in settlement events.
 * Readers request metadata without archive I/O, or explicitly resolve bounded text content.
 */
import type { AgentExactRunControlRef } from '@tangle-network/agent-interface'
import { maybeReaderFor, readOpenCodeSessionExport } from '@tangle-network/harness-sessions'
import { deepFreezeCandidate } from '../candidate-execution/digest'
import { contentAddress } from '../durable/content-address'
import { ValidationError } from '../errors'
import { recordValue } from '../record-value'
import {
  type BoundHarnessSession,
  HARNESS_TRANSCRIPT_DENY as DENY,
  HARNESS_TRANSCRIPT_READ_LIMITS,
  type HarnessTranscriptMetadata,
  type HarnessTranscriptReadOptions,
  parseRetainedHarnessTranscript,
  type RetainedHarnessTranscriptCapture,
  readBoundHarnessSessions,
  resolveHarnessTranscriptCapture,
} from './retained-harness-transcript'
import { RUNTIME_LIMIT_DEFAULTS, runtimeLimitMs, setLimitTimeout } from './runtime-limits'
import { evidenceStore } from './supervise/run-persistence'
import type { ExecutorNodeContext, ResultBlobStore } from './supervise/types'

const {
  maxFileBytes: MAX_FILE_BYTES,
  maxTotalBytes: MAX_TOTAL_BYTES,
  maxFiles: MAX_FILES,
} = HARNESS_TRANSCRIPT_READ_LIMITS

export {
  type BoundHarnessSession,
  HARNESS_TRANSCRIPT_READ_LIMITS,
  type HarnessFileBinding,
  type HarnessTranscriptMetadata,
  type HarnessTranscriptReadLimits,
  type HarnessTranscriptReadOptions,
  type RetainedHarnessTranscriptCapture,
  type RetainedHarnessTranscriptDescriptor,
  readBoundHarnessSessions,
  resolveHarnessTranscriptCapture,
  retainHarnessTranscript,
} from './retained-harness-transcript'

/**
 * Files a capture carries beside a harness's session stores: history and todo files, and for
 * opencode, whose store is SQLite that a text capture cannot carry, the sidecar's own per-session
 * records under `.opencode` and the JSON exports written under `export` (`exportNativeSessions`,
 * and a shared-box worker). The sidecar's records come first, so an export can never push the
 * agent's own record out of the byte budget.
 */
const CAPTURE_ONLY_PATHS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'claude-code': Object.freeze(['.claude/history.jsonl', '.claude/todos']),
  codex: Object.freeze(['.codex/history.jsonl']),
  opencode: Object.freeze([
    '.opencode/sessions',
    '.opencode/messages',
    '.local/share/opencode/export',
    '.local/share/opencode/storage',
    '.local/share/opencode/log',
  ]),
})

/** Where a harness keeps the session files that hold the conversation: every text store
 *  harness-sessions declares for it (`STORES`, through its reader), then its capture-only paths. */
function harnessRoots(harness: string): readonly string[] {
  const stores = (maybeReaderFor(harness)?.stores ?? []).filter(
    (store) => store.write !== 'sqlite-wal' && !store.root.startsWith('evidence/'),
  )
  return [...new Set(stores.map((store) => store.root)), ...(CAPTURE_ONLY_PATHS[harness] ?? [])]
}

export const HARNESS_TRANSCRIPT_SCHEMA_VERSION = 1 as const

export interface HarnessTranscriptFile {
  readonly path: string
  readonly bytes: number
  readonly content: string
  /** Original provider-native path and source, independent of the archive's storage layout. */
  readonly attribution?: HarnessTranscriptMetadata['files'][number]['attribution']
}

/** Exact execution coordinates supplied by the trusted Bridge or provider capture owner. */
export interface HarnessTranscriptBinding {
  readonly kind: 'bridge' | 'provider'
  /** Required for provider captures; identifies the exact admitted native run. */
  readonly controlRef?: AgentExactRunControlRef
  readonly node?: ExecutorNodeContext
  readonly sessionId: string
  readonly nativeSessionId: string
  /** Ordered native sessions observed across retries of this exact execution. */
  readonly nativeSessionIds?: readonly string[]
  readonly profileDigest: string
  readonly runs: readonly { readonly runId: string; readonly requestDigest: string }[]
}

export interface HarnessTranscriptArtifact {
  readonly schemaVersion: typeof HARNESS_TRANSCRIPT_SCHEMA_VERSION
  readonly harness: string
  readonly binding?: HarnessTranscriptBinding
  readonly source?: HarnessTranscriptMetadata['source']
  readonly files: readonly HarnessTranscriptFile[]
  /** Paths found but not read, with why — a gap named is a gap an operator can act on. */
  readonly skipped: readonly { readonly path: string; readonly reason: string }[]
  readonly omitted?: HarnessTranscriptMetadata['omitted']
}

/** Why no transcript reached a record, from either the capture or the settle path. */
export type HarnessTranscriptUnavailableReason =
  | 'unsupported-environment'
  | 'unknown-harness'
  | 'no-transcript'
  | 'enumeration-failed'
  /** No environment was ever created for this child, so there is no transcript and never
   *  was one. The admission refusal of #1240 is the measured case: a budget pool that
   *  refuses an unknown dollar cost kills the child before it runs. Distinct from
   *  `unsupported-environment`, which means a box existed and could not be read. */
  | 'execution-never-started'
  /** An environment WAS created and the child ran, but the capture never executed — the
   *  deadline/abort path closes the stream with `iterator.return()`, which runs the
   *  generator's `finally` and skips its `catch`. Says only what is known: this child had a
   *  transcript and nobody read it. Never collapse it into `execution-never-started`; that
   *  would report a child that reasoned for twenty seconds as one that never ran. */
  | 'capture-did-not-run'
  /** Opted-in capture failed; the task result is retained independently. */
  | 'capture-failed'
  /** This executor implements no transcript port at all: a CLI, in-process, bridge, or
   *  sandbox-session executor that has no capture yet. An absence by construction, never a
   *  failure — and never a claim that the harness wrote nothing. */
  | 'executor-exposes-no-transcript'
  /** Session files were found and none was carried: every path was refused, over budget,
   *  unreadable, or skipped by an abort. The `skipped` list beside this reason names each one,
   *  so "there was a transcript and it was not kept" never reads as "no transcript". */
  | 'nothing-carried'
  /** The capture succeeded and the blob write did not. The transcript existed in memory and
   *  never reached disk; mirrors `trace-persistence-failed` on the tool-span receipt. */
  | 'transcript-persistence-failed'
  /** Workspace bytes survived but their transcript descriptor could not be constructed. */
  | 'retained-projection-failed'

export interface HarnessTranscriptUnavailable {
  readonly status: 'unavailable'
  readonly reason: HarnessTranscriptUnavailableReason
  /** Present with `nothing-carried`: the paths that existed and why each was not read. */
  readonly skipped?: readonly { readonly path: string; readonly reason: string }[]
}

/**
 * What the executor holds before settlement: a retained descriptor, inline files, or absence.
 *
 * Never embedded in a settlement event. The scope persists it under its own content
 * ref and records the {@link HarnessTranscriptEvidence} receipt instead, so the settlement stays
 * small and a replay pays nothing for a transcript nobody opens.
 */
export type HarnessTranscriptCapture =
  | RetainedHarnessTranscriptCapture
  | {
      readonly status: 'captured'
      readonly artifact: HarnessTranscriptArtifact
      readonly fileCount: number
      readonly totalBytes: number
      /** Non-zero when some transcript was found but deliberately not carried. */
      readonly skippedCount: number
      readonly coverageComplete?: boolean
      readonly missing?: readonly string[]
      /** `true`: the host has proof that the whole process tree of the run is gone, for example a
       *  process scope that the Bridge emptied. A process's exit alone is not enough: its children
       *  can outlive it. A capture asked for with `ending: 'unknown'` is complete only with `true`;
       *  `false` keeps the source environment after every ending. */
      readonly agentStopped?: boolean
    }
  | HarnessTranscriptUnavailable

/**
 * The durable receipt on a settlement: a content-addressed pointer to a persisted
 * {@link HarnessTranscriptArtifact} or a retained descriptor, or the exact reason there is none. A SIBLING of the tool-span
 * `trace` receipt, never nested inside it — a dropped child has zero tool spans and an
 * unavailable trace, and it is precisely the child whose transcript this exists to keep.
 */
export type HarnessTranscriptEvidence =
  | {
      readonly status: 'available'
      /** Content-addressed pointer to a persisted `HarnessTranscriptArtifact` in the run's blobs. */
      readonly transcriptRef: string
      readonly harness: string
      readonly fileCount: number
      readonly totalBytes: number
      /** Non-zero when some transcript was found but deliberately not carried. */
      readonly skippedCount: number
      /** Retained source coverage, independent of text projection limits. */
      readonly coverageComplete?: boolean
      readonly missing?: readonly string[]
    }
  | HarnessTranscriptUnavailable

/** The two optional environment reads the capture needs. Public because `captureHarnessTranscript`
 *  is, so a BYO executor can satisfy it with any box that offers a bounded `read` and an `exec`. */
export interface ReadableEnvironment {
  readonly read?: (path: string, options?: { readonly signal?: AbortSignal }) => Promise<string>
  readonly exec?: (
    command: string,
    options?: Record<string, unknown>,
  ) => Promise<{ readonly stdout?: string; readonly exitCode?: number }>
}

function unavailable(reason: HarnessTranscriptUnavailableReason): HarnessTranscriptUnavailable {
  return Object.freeze({ status: 'unavailable', reason })
}

/** The one place an absent transcript is spelled, so every settlement reads the same — the
 *  settle path needs it for the reasons only IT can know (an executor that offers no transcript,
 *  a child that never started), which the capture itself never sees. */
export function harnessTranscriptUnavailable(
  reason: HarnessTranscriptUnavailableReason,
): HarnessTranscriptUnavailable {
  return unavailable(reason)
}

/**
 * Read one executor's harness-transcript receipt without letting a broken port escape.
 *
 * The three answers this has to keep apart, because #1214 and #1244 are both about an artifact
 * that reads as coverage without being coverage:
 *   - `available`                              the transcript survived;
 *   - a reason the CAPTURE produced            a box existed and could not be read;
 *   - `executor-exposes-no-transcript`     this runtime has no transcript to offer at all;
 *   - `execution-never-started`                no environment was ever created (the executor's
 *                                              own seed, set before `create`);
 *   - `capture-did-not-run`                    the port answered nothing, so the capture was
 *                                              skipped rather than attempted and failed.
 *
 * Mirrors the supervise scope's `readInteractiveSession`: an absence is always a named reason,
 * never `undefined`. The scope reads each child with it, and `supervise` reads the root with it.
 */
/**
 * The longest a settle waits for an executor's final transcript. The provider executor's own
 * steps are bounded (the harness stop at 30 s, each native copy by its port's `nativeTimeoutMs`,
 * 120 s by default), so this guards only an executor that never answers.
 */
export const HARNESS_TRANSCRIPT_SETTLE_TIMEOUT_MS =
  RUNTIME_LIMIT_DEFAULTS['harness-transcript-settle-seconds'] * 1000

/** The settle bound in effect: the run's `harness-transcript-settle-seconds`; `Infinity` when unlimited. */
export function harnessTranscriptSettleMs(): number {
  return runtimeLimitMs('harness-transcript-settle-seconds')
}

/**
 * Wait, bounded, until the executor's transcript is final (`Executor.harnessTranscriptSettled`).
 * Never throws: on a timeout or a failure the read that follows reports what was kept.
 */
export async function settleHarnessTranscript(
  executor: { harnessTranscriptSettled?: () => Promise<void> },
  timeoutMs: number = harnessTranscriptSettleMs(),
): Promise<void> {
  if (!executor.harnessTranscriptSettled) return
  let clear = (): void => {}
  try {
    await Promise.race([
      Promise.resolve().then(() => executor.harnessTranscriptSettled?.()),
      new Promise<void>((resolve) => {
        clear = setLimitTimeout(resolve, timeoutMs)
      }),
    ])
  } catch {
    // The transcript read that follows names what was kept.
  } finally {
    clear()
  }
}

export function readHarnessTranscript(executor: {
  harnessTranscript?: () => unknown
}): HarnessTranscriptCapture {
  if (!executor.harnessTranscript) {
    return harnessTranscriptUnavailable('executor-exposes-no-transcript')
  }
  let reported: unknown
  try {
    reported = executor.harnessTranscript()
  } catch {
    return harnessTranscriptUnavailable('executor-exposes-no-transcript')
  }
  if (reported === undefined) return harnessTranscriptUnavailable('capture-did-not-run')
  const capture = reported as HarnessTranscriptCapture
  if (capture.status === 'captured' && capture.artifact) return capture
  if (capture.status === 'retained' && capture.descriptor) return capture
  if (capture.status === 'unavailable' && capture.reason) return capture
  return harnessTranscriptUnavailable('executor-exposes-no-transcript')
}

/**
 * Bounds on the session export, per capture. The capture runs after every turn and again at
 * release, so they bound how long a turn's end or a teardown can wait on it; each session they
 * leave out is named in `skipped`.
 */
const MAX_SESSION_EXPORTS = 32
const SESSION_EXPORT_SECONDS = 120
/** The script starts no export after SESSION_EXPORT_SECONDS and bounds each one at 30 s, so it
 *  ends inside this. It is passed to `exec`, because the Sandbox SDK's default is 30 s. */
const SESSION_EXPORT_EXEC_MS = (SESSION_EXPORT_SECONDS + 60) * 1000
const SESSION_EXPORT_DIR = '~/.local/share/opencode/export'
/** The reason of the entry that says a listing was cut. What it left out has no name to give. */
const LISTING_TRUNCATED = 'enumeration-truncated'

/**
 * The export, run in the box. For each sidecar record it reads the runtime home and the agent's own
 * session, and writes `opencode export` of that session and of every subagent session under it to
 * `export`, where the capture reads them. The sidecar's messages name the direct subagents, and
 * each export names the subagents of its session. It prints one `<state> <sessionId>` line per
 * session: `exported`, `failed`, or `unexported` (over a bound), then `done`. Every capture exports
 * again, because a later turn can continue a session and the store changes with every turn; an
 * export takes about 2 s in a Tangle box. Each export goes to a temporary file first, so a failed
 * or interrupted export never leaves a partial file for the capture to read.
 */
const SESSION_EXPORT_SCRIPT = String.raw`cd "$HOME" 2>/dev/null || exit 0
out="$HOME/.local/share/opencode/export"
t=""; command -v timeout >/dev/null 2>&1 && t="timeout 30"
start=$(date +%s); n=0
for rec in .opencode/sessions/*.json; do
  [ -f "$rec" ] || continue
  h=$(sed -n 's/.*"providerSessionHome"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$rec" | head -n 1)
  p=$(sed -n 's/.*"providerSessionId"[[:space:]]*:[[:space:]]*"\(ses_[A-Za-z0-9]*\)".*/\1/p' "$rec" | head -n 1)
  db="$h/.local/share/opencode/opencode.db"
  case "$h" in /*) [ -f "$db" ] || continue ;; *) continue ;; esac
  ids=$(grep -rhoE '<task id=\\?"ses_[A-Za-z0-9]+|task_id: ses_[A-Za-z0-9]+|"sessionId"[[:space:]]*:[[:space:]]*"ses_[A-Za-z0-9]+' ".opencode/messages/$(basename "$rec" .json)" 2>/dev/null | grep -oE 'ses_[A-Za-z0-9]+' | sort -u)
  queue="$p $ids"; seen=" "
  while set -- $queue; [ $# -gt 0 ]; do
    id=$1; shift; queue="$*"
    case "$seen" in *" $id "*) continue ;; esac
    seen="$seen$id "
    n=$((n + 1))
    if [ "$n" -gt ${MAX_SESSION_EXPORTS} ] || [ $(($(date +%s) - start)) -ge ${SESSION_EXPORT_SECONDS} ]; then echo "unexported $id"; continue; fi
    mkdir -p "$out" && tmp=$(mktemp) || { echo "failed $id"; continue; }
    if HOME="$h" XDG_DATA_HOME="$h/.local/share" XDG_CONFIG_HOME="$h/.config" XDG_STATE_HOME="$h/.local/state" XDG_CACHE_HOME="$h/.cache" OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_MODELS_FETCH=1 $t opencode export "$id" > "$tmp" 2>/dev/null && [ -s "$tmp" ]; then
      mv "$tmp" "$out/$id.json" && echo "exported $id"
      queue="$queue $(grep -oE '"sessionId"[[:space:]]*:[[:space:]]*"ses_[A-Za-z0-9]+' "$out/$id.json" | grep -oE 'ses_[A-Za-z0-9]+' | sort -u | tr '\n' ' ')"
    else
      rm -f "$tmp"; echo "failed $id"
    fi
  done
done
echo done`

/**
 * Export the native opencode sessions a Tangle box's sidecar names: the agent's own, and each
 * subagent's, so the capture carries every step (#1264) in the harness's own records (#2568).
 *
 * The sidecar runs opencode under a private runtime home and records the session under
 * `.opencode/sessions` and `.opencode/messages`. The native conversations are only in the runtime
 * home's `opencode.db`, which a text capture cannot carry. Each sidecar record names that home as
 * `providerSessionHome`, so `opencode export` reads the sessions from there. A shared-box worker
 * exports its own subagents after each turn (#1371) and keeps no sidecar record, so the export
 * finds nothing to do for it.
 *
 * Returns the sessions it could not export, as `skipped` entries. An export that did not run, or
 * stopped before its `done` line, is named once, because the sessions it did not reach are
 * unknown.
 */
async function exportNativeSessions(
  environment: ReadableEnvironment,
  signal?: AbortSignal,
): Promise<{ readonly path: string; readonly reason: string }[]> {
  if (!environment.exec || signal?.aborted) return []
  let stdout: string
  try {
    const result = await environment.exec(SESSION_EXPORT_SCRIPT, {
      timeoutMs: SESSION_EXPORT_EXEC_MS,
      ...(signal ? { signal } : {}),
    })
    stdout = result.stdout ?? ''
  } catch {
    return [{ path: SESSION_EXPORT_DIR, reason: 'session-export-did-not-run' }]
  }
  const lines = stdout.split('\n').map((line) => line.trim())
  const gaps: { path: string; reason: string }[] = []
  for (const line of lines) {
    const match = /^(failed|unexported) (ses_[A-Za-z0-9]+)$/u.exec(line)
    if (match === null) continue
    gaps.push({
      path: `${SESSION_EXPORT_DIR}/${match[2]}.json`,
      reason: match[1] === 'failed' ? 'session-export-failed' : 'session-export-over-bound',
    })
  }
  if (!lines.includes('done')) {
    gaps.push({ path: SESSION_EXPORT_DIR, reason: 'session-export-incomplete' })
  }
  return gaps
}

/**
 * Narrow an environment's captured bytes to the native session its own record names for one exact
 * dispatch, or answer `undefined` when they do not prove a whole one.
 *
 * `.opencode/sessions/<sessionId>.json` pairs the session Runtime dispatched with the native
 * session that answered it, and the export beside it holds that native session and its subagents.
 * The shared family reader checks every session's identity, integrity and parent. A missing
 * subagent, a failed export or a record for another session proves nothing. The sidecar's own
 * records of the dispatched session stay; other sessions of a shared environment are left out.
 */
export async function environmentNativeSession(
  artifact: HarnessTranscriptArtifact,
  sessionId: string,
  signal?: AbortSignal,
): Promise<
  | { nativeSessionId: string; capture: Extract<HarnessTranscriptCapture, { status: 'captured' }> }
  | undefined
> {
  if (artifact.harness !== 'opencode') return undefined
  const recordPath = `/.opencode/sessions/${sessionId}.json`
  const own = (path: string): boolean =>
    path.endsWith(recordPath) || path.includes(`/.opencode/messages/${sessionId}/`)
  // An export that failed can leave an earlier turn's file behind, and one that was not carried
  // may be a subagent its parent never recorded. A cut listing may have left out either.
  const exported = SESSION_EXPORT_DIR.slice(1)
  const gap = ({ path, reason }: { path: string; reason: string }): boolean =>
    path.includes(exported) || own(path) || reason.startsWith(LISTING_TRUNCATED)
  if (artifact.skipped.some(gap)) return undefined
  const sessions = artifact.files.flatMap((file) => {
    const id = /\/export\/(ses_[A-Za-z0-9]+)\.json$/u.exec(file.path)?.[1]
    return id !== undefined && file.path.includes(exported)
      ? [{ path: file.path, name: `${id}.json`, nativeSessionId: id, content: file.content }]
      : []
  })
  try {
    const record = artifact.files.find(({ path }) => path.endsWith(recordPath))
    const named = record && recordValue(JSON.parse(record.content))
    const nativeSessionId = named?.id === sessionId ? named.providerSessionId : undefined
    if (typeof nativeSessionId !== 'string') return undefined
    const { sessions: family } = await readBoundHarnessSessions({
      nativeSessionId,
      files: sessions.map(({ name, nativeSessionId: id }) => ({ path: name, nativeSessionId: id })),
      read: async ({ path }) =>
        new TextEncoder().encode(sessions.find((session) => session.name === path)!.content),
      parse: (text, file) =>
        readOpenCodeSessionExport(text, { nativeSessionId: file.nativeSessionId }),
      ...(signal ? { signal } : {}),
    })
    const members = new Set(family.map((session) => session.nativeSessionId))
    // A subagent its parent never recorded, as after a failed task, is still part of the family.
    const unrecorded = sessions.some(({ nativeSessionId: id, content }) => {
      const parent = recordValue(recordValue(JSON.parse(content))?.info)?.parentID
      return !members.has(id) && typeof parent === 'string' && members.has(parent)
    })
    if (unrecorded) return undefined
    const carried = new Set(
      sessions.filter((session) => members.has(session.nativeSessionId)).map(({ path }) => path),
    )
    const files = artifact.files.filter(({ path }) => carried.has(path) || own(path))
    const capture = capturedTranscript({ ...artifact, files, skipped: [] }, true)
    return capture.status === 'captured' ? { nativeSessionId, capture } : undefined
  } catch {
    return undefined
  }
}

interface Enumeration {
  /** Paths to read, at most MAX_FILES of them. */
  readonly paths: readonly string[]
  /** What the enumeration itself left out, named — never folded silently into "no transcript". */
  readonly omitted: readonly { readonly path: string; readonly reason: string }[]
}

/**
 * Enumerate candidate transcript paths inside the environment.
 *
 * `find -printf` is given the roots and prints one `size<TAB>path` line per file. A missing root
 * is not an error: a child that never used a harness has no directory for it. GNU find is the
 * target (the Tangle Linux box); BSD and BusyBox `find` have no `-printf`, their error is
 * discarded by `2>/dev/null`, and the empty listing then reads as `no-transcript` — that is a
 * known limit, not a fallback. A path-only line (no size) is still accepted and bounded after
 * the read, which is what a stub or a wrapped `find` produces, not what BSD does.
 *
 * Two omissions used to be silent, so `skippedCount` could read 0 on an incomplete capture: a
 * `-size` filter dropped oversized files before they were ever listed, and `head` cut the listing
 * at MAX_FILES with nothing saying so. Both are reported now: an oversized file is skipped by its
 * listed size WITHOUT being read, and a listing that overflows carries one
 * `enumeration-truncated` entry naming the bound.
 */
async function enumerate(
  environment: ReadableEnvironment,
  roots: readonly string[],
  signal?: AbortSignal,
): Promise<Enumeration | undefined> {
  if (!environment.exec) return undefined
  const quoted = roots.map((r) => `"$HOME/${r}"`).join(' ')
  // One past the bound, so an exact overflow is observable rather than indistinguishable from
  // a listing that happened to be full.
  const command = `find ${quoted} -type f -printf '%s\\t%p\\n' 2>/dev/null | head -${MAX_FILES + 1}`
  try {
    const result = await environment.exec(command, signal ? { signal } : undefined)
    const lines = (result.stdout ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
    const omitted: { path: string; reason: string }[] = []
    const paths: string[] = []
    for (const line of lines.slice(0, MAX_FILES)) {
      const tab = line.indexOf('\t')
      const path = tab === -1 ? line : line.slice(tab + 1)
      const size = tab === -1 ? undefined : Number(line.slice(0, tab))
      if (size !== undefined && Number.isFinite(size) && size > MAX_FILE_BYTES) {
        omitted.push({ path, reason: 'file-exceeds-byte-bound' })
        continue
      }
      paths.push(path)
    }
    if (lines.length > MAX_FILES) {
      omitted.push({ path: roots.join(' '), reason: `${LISTING_TRUNCATED}-at-${MAX_FILES}` })
    }
    return { paths, omitted }
  } catch {
    return undefined
  }
}

/**
 * Read the harness transcript out of one LIVE environment.
 *
 * Call this before the environment is destroyed — on the settled path that means before the
 * result is built, since the `finally` that destroys runs after. It never throws: a teardown
 * must not fail because evidence could not be collected, and every failure mode is a named
 * `reason` the settled receipt carries instead of an empty artifact that reads as coverage.
 */
export async function captureHarnessTranscript(
  environment: ReadableEnvironment | undefined,
  harness: string | undefined,
  signal?: AbortSignal,
): Promise<HarnessTranscriptCapture> {
  if (!environment?.read) return unavailable('unsupported-environment')
  // Narrow `harness` before use: the roots lookup alone does not, and an artifact must
  // name the harness it came from.
  if (harness === undefined) return unavailable('unknown-harness')
  const roots = harnessRoots(harness)
  if (roots.length === 0) return unavailable('unknown-harness')

  // Before the listing, so the sessions it exports are listed with the rest.
  const unexported = harness === 'opencode' ? await exportNativeSessions(environment, signal) : []
  const enumerated = await enumerate(environment, roots, signal)
  if (enumerated === undefined) return unavailable('enumeration-failed')
  const { paths } = enumerated
  if (paths.length === 0 && enumerated.omitted.length === 0 && unexported.length === 0) {
    return unavailable('no-transcript')
  }

  const files: HarnessTranscriptFile[] = []
  // Seeded with what the export and the enumeration left out, so an incomplete capture is never
  // a receipt with skippedCount 0.
  const skipped: { path: string; reason: string }[] = [...unexported, ...enumerated.omitted]
  let total = 0
  for (const path of paths) {
    // Stop on abort rather than attempting every remaining read and failing each: a
    // cancelled run should leave the dying environment alone, not make MAX_FILES doomed
    // calls into it. The remainder is still named in `skipped`.
    if (signal?.aborted) {
      skipped.push({ path, reason: 'aborted' })
      continue
    }
    if (DENY.test(path)) {
      skipped.push({ path, reason: 'denied-credential-shaped-path' })
      continue
    }
    if (total >= MAX_TOTAL_BYTES) {
      skipped.push({ path, reason: 'total-byte-budget-exhausted' })
      continue
    }
    try {
      const content = await environment.read(path, signal ? { signal } : undefined)
      const bytes = Buffer.byteLength(content, 'utf8')
      if (bytes > MAX_FILE_BYTES) {
        skipped.push({ path, reason: 'file-exceeds-byte-bound' })
        continue
      }
      // Checked AFTER the read so the ceiling is exact. A pre-read check let one child land at
      // MAX_TOTAL_BYTES plus one more file, about 18 MB against a stated 16 (#1248).
      if (total + bytes > MAX_TOTAL_BYTES) {
        skipped.push({ path, reason: 'total-byte-budget-exhausted' })
        continue
      }
      files.push(Object.freeze({ path, bytes, content }))
      total += bytes
    } catch {
      skipped.push({ path, reason: 'read-failed' })
    }
  }
  return capturedTranscript({
    schemaVersion: HARNESS_TRANSCRIPT_SCHEMA_VERSION,
    harness,
    files,
    skipped,
  })
}

/**
 * A transcript this process holds in memory, one JSON line per record, as a capture under the same
 * bounds a box's session files get: each file at most MAX_FILE_BYTES, all files together at most
 * MAX_TOTAL_BYTES. Lines fill `<name>-000.jsonl`, `<name>-001.jsonl`, ... in order, and a line is
 * never split. A line longer than one file, and every line past the total, is named in `skipped`
 * with its line number, so a cut transcript never reads as the whole one.
 */
export function harnessTranscriptFromLines(
  harness: string,
  name: string,
  lines: ReadonlyArray<string>,
): HarnessTranscriptCapture {
  if (lines.length === 0) return unavailable('no-transcript')
  const files: HarnessTranscriptFile[] = []
  const skipped: { path: string; reason: string }[] = []
  let total = 0
  let chunk: string[] = []
  let chunkBytes = 0
  const flush = (): void => {
    if (chunk.length === 0) return
    const content = `${chunk.join('\n')}\n`
    files.push(
      Object.freeze({
        path: `${name}-${String(files.length).padStart(3, '0')}.jsonl`,
        bytes: Buffer.byteLength(content, 'utf8'),
        content,
      }),
    )
    chunk = []
    chunkBytes = 0
  }
  lines.forEach((line, index) => {
    const bytes = Buffer.byteLength(line, 'utf8') + 1
    const where = `${name} line ${index + 1}`
    if (bytes > MAX_FILE_BYTES) {
      skipped.push({ path: where, reason: 'file-exceeds-byte-bound' })
      return
    }
    if (total + bytes > MAX_TOTAL_BYTES) {
      skipped.push({ path: where, reason: 'total-byte-budget-exhausted' })
      return
    }
    if (chunkBytes + bytes > MAX_FILE_BYTES) flush()
    chunk.push(line)
    chunkBytes += bytes
    total += bytes
  })
  flush()
  return capturedTranscript({
    schemaVersion: HARNESS_TRANSCRIPT_SCHEMA_VERSION,
    harness,
    files,
    skipped,
  })
}

/**
 * Persist a capture under its own content ref and return the receipt a settlement carries.
 *
 * The scope calls this, not the executor: storage stays out of every provider and destroy site,
 * exactly as the tool-span trace is persisted by `captureWorkerTraceEvidence` and not by the
 * source that collected it. A capture that is already unavailable passes through untouched.
 */
export async function persistHarnessTranscript(
  capture: HarnessTranscriptCapture,
  blobs: Pick<ResultBlobStore, 'put'>,
): Promise<HarnessTranscriptEvidence> {
  if (capture.status === 'unavailable') return capture
  const artifact =
    capture.status === 'captured'
      ? capture.artifact
      : parseRetainedHarnessTranscript(capture.descriptor)
  const transcriptRef = contentAddress(artifact)
  try {
    await evidenceStore(blobs).put(transcriptRef, artifact)
  } catch {
    return unavailable('transcript-persistence-failed')
  }
  return Object.freeze({
    status: 'available',
    transcriptRef,
    harness: artifact.harness,
    fileCount: capture.fileCount,
    totalBytes: capture.totalBytes,
    skippedCount: capture.skippedCount,
    ...(capture.status === 'retained'
      ? {
          coverageComplete:
            capture.descriptor.source.coverageComplete && capture.descriptor.missing.length === 0,
          missing: capture.descriptor.missing,
        }
      : { coverageComplete: capture.coverageComplete, missing: capture.missing }),
  })
}

/**
 * Rehydrate the exact persisted transcript a receipt points at, or `undefined` when the receipt
 * says there is none. Throws only when the receipt claims a blob the store does not hold — that
 * is corruption, not absence, and must not read as "no transcript".
 */
export function harnessTranscriptArtifact(
  evidence: HarnessTranscriptEvidence,
  blobs: Pick<ResultBlobStore, 'get'>,
  options: HarnessTranscriptReadOptions & { content: false },
): Promise<HarnessTranscriptMetadata | undefined>
export function harnessTranscriptArtifact(
  evidence: HarnessTranscriptEvidence,
  blobs: Pick<ResultBlobStore, 'get'>,
  options?: HarnessTranscriptReadOptions & { content?: true },
): Promise<HarnessTranscriptArtifact | undefined>
export async function harnessTranscriptArtifact(
  evidence: HarnessTranscriptEvidence,
  blobs: Pick<ResultBlobStore, 'get'>,
  options: HarnessTranscriptReadOptions = {},
): Promise<HarnessTranscriptArtifact | HarnessTranscriptMetadata | undefined> {
  if (evidence.status !== 'available') return undefined
  const raw = await blobs.get(evidence.transcriptRef)
  let capture: HarnessTranscriptCapture
  if (isHarnessTranscriptArtifact(raw)) {
    capture = {
      status: 'captured',
      artifact: raw,
      fileCount: raw.files.length,
      totalBytes: raw.files.reduce((sum, file) => sum + file.bytes, 0),
      skippedCount: raw.skipped.length,
    }
  } else {
    if (
      raw === null ||
      typeof raw !== 'object' ||
      Reflect.get(raw, 'kind') !== 'retained-harness-transcript'
    )
      throw new ValidationError(
        `harnessTranscriptArtifact: blob store has no transcript artifact for '${evidence.transcriptRef}'`,
      )
    const descriptor = parseRetainedHarnessTranscript(raw)
    if (contentAddress(descriptor) !== evidence.transcriptRef)
      throw new ValidationError('Retained transcript descriptor does not match its transcriptRef')
    capture = {
      status: 'retained',
      descriptor,
      fileCount: descriptor.files.length,
      totalBytes: descriptor.files.reduce((sum, file) => sum + file.bytes, 0),
      skippedCount: descriptor.skipped.length,
    }
  }
  if (contentAddress(raw) !== evidence.transcriptRef)
    throw new ValidationError('Transcript artifact does not match its transcriptRef')
  return options.content === false
    ? resolveHarnessTranscriptCapture(capture, { ...options, content: false })
    : resolveHarnessTranscriptCapture(capture, { ...options, content: true })
}

/** Every entry, not just the arrays: a blob with `files: [null]` is corruption, not a transcript. */
function isHarnessTranscriptArtifact(value: unknown): value is HarnessTranscriptArtifact {
  if (value === null || typeof value !== 'object') return false
  const artifact = value as Partial<HarnessTranscriptArtifact>
  return (
    artifact.schemaVersion === HARNESS_TRANSCRIPT_SCHEMA_VERSION &&
    typeof artifact.harness === 'string' &&
    Array.isArray(artifact.files) &&
    artifact.files.every(
      (file) =>
        file !== null &&
        typeof file === 'object' &&
        typeof file.path === 'string' &&
        typeof file.content === 'string' &&
        Number.isSafeInteger(file.bytes) &&
        file.bytes >= 0,
    ) &&
    Array.isArray(artifact.skipped) &&
    artifact.skipped.every(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        typeof entry.path === 'string' &&
        typeof entry.reason === 'string',
    )
  )
}

/** All transcript producers share artifact accounting and the empty/partial distinction. */
function capturedTranscript(
  artifact: HarnessTranscriptArtifact,
  coverageComplete?: boolean,
): HarnessTranscriptCapture {
  const { files, skipped } = artifact
  if (!files.length)
    return deepFreezeCandidate({
      status: 'unavailable' as const,
      reason: 'nothing-carried' as const,
      skipped,
    })
  return deepFreezeCandidate({
    status: 'captured' as const,
    artifact,
    fileCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    skippedCount: skipped.length,
    ...(coverageComplete === undefined ? {} : { coverageComplete, missing: [] }),
  })
}

/** Local native bytes enter the same artifact/settlement path as every other transcript. */
export async function captureBoundHarnessTranscript<S extends BoundHarnessSession>(
  input: Parameters<typeof readBoundHarnessSessions<S>>[0] & {
    readonly harness: string
    readonly binding: HarnessTranscriptBinding
  },
): Promise<HarnessTranscriptCapture> {
  if (
    input.binding.nativeSessionId !== input.nativeSessionId ||
    JSON.stringify(input.binding.nativeSessionIds ?? [input.binding.nativeSessionId]) !==
      JSON.stringify(input.nativeSessionIds ?? [input.nativeSessionId]) ||
    !input.binding.sessionId ||
    !/^sha256:[a-f0-9]{64}$/.test(input.binding.profileDigest) ||
    !input.binding.runs.length ||
    input.binding.runs.some((run) => !run.runId || !/^sha256:[a-f0-9]{64}$/.test(run.requestDigest))
  )
    throw new ValidationError('Native capture binding is incomplete')
  const files: HarnessTranscriptFile[] = []
  await readBoundHarnessSessions({
    ...input,
    read: async (file, signal) => {
      const bytes = await input.read(file, signal)
      files.push({
        path: file.path,
        bytes: bytes.byteLength,
        content: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      })
      return bytes
    },
  })
  return capturedTranscript(
    { schemaVersion: 1, harness: input.harness, binding: input.binding, files, skipped: [] },
    true,
  )
}
