import { mkdirSync, realpathSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { canonicalCandidateDigest, sha256DigestSchema } from '@tangle-network/agent-interface'
import type { SandboxResources } from '@tangle-network/sandbox'
import { z } from 'zod'
import { scanMaterializedWorkspaceManifest } from '../../candidate-execution/artifacts'
import { canonicalCandidateBytes } from '../../candidate-execution/digest'
import { contentAddress } from '../../durable/content-address'
import {
  appendCommittedJsonLine,
  readCommittedJsonLines,
  withJsonlFileLock,
} from '../../durable/jsonl-file'
import { ValidationError } from '../../errors'
import type { MakeWorkerAgent } from '../../mcp/tools/coordination-contracts'
import { defaultRunCommand, runSettledCommand } from '../../mcp/worktree-harness'
import type { DeclaredCheckPlacement } from '../declared-check'
import { isolatedCheckOutputEvidenceSchema } from '../isolated-check-result'
import {
  type IsolatedCheckBox,
  type IsolatedCheckBoxEvidence,
  runIsolatedCheck,
} from '../isolated-checker'
import {
  type IsolatedCheckOutputDeclaration,
  type IsolatedCheckOutputEvidence,
  type IsolatedCheckOutputFailure,
  type IsolatedCheckOutputOptions,
  localCheckOutputReader,
  prepareIsolatedCheckOutputs,
  retainIsolatedCheckOutputs,
} from '../isolated-checker-outputs'
import type { CompletionCheckContext } from './completion-gate'
import { runtimeCheckFactory } from './flow-brain'
import type { AgentGraph, GraphTopology, RunGraphOptions } from './graph'
import { type GraphRunFacts, graphRunFacts } from './graph-run-facts'
import { holdsCheckNode, parseGraphSubtaskTopology } from './graph-topology'
import {
  attestRuntimeOwnedNoProviderDispatch,
  attestRuntimeOwnedPendingExecutor,
  finalizeRuntimeOwnedPendingExecutor,
} from './materialization'
import {
  prepareRetainedExecutor,
  registerRetainedExecutorPreparation,
  retainedExecutorContext,
} from './retained-executor'
import { createPushTraceSource } from './trace-source'
import type { AgentSpec, Executor, ExecutorFactory, ExecutorResult } from './types'

/** An environment-owned check command, run outside the agent's conversation. */
export interface GraphCommandCheck {
  readonly command: string
  readonly timeoutMs?: number
}

/** A graph node that runs a command instead of an agent: no model, no seat. Locally it runs in the
 *  run's working directory; with `RunGraphOptions.checkPlacement` it runs in a fresh Sandbox box
 *  built from `environment`, through the box runner a declared check uses. */
export interface GraphCheckNode {
  readonly command: string
  /** Default 15 minutes. */
  readonly timeoutMs?: number
  /** The box image under `checkPlacement`; required there, unused locally. */
  readonly environment?: string
  /** Domains a box may reach. Absent or empty: egress is blocked. Unused locally. */
  readonly egress?: readonly string[]
  /** The box's Sandbox runtime under `checkPlacement`. Absent: the Sandbox default. */
  readonly runtime?: IsolatedCheckBox['runtime']
  /** Environment variable names the command needs; a missing one fails the node. In a box they
   *  resolve only from the placement's `env`, the run owner's secrets. */
  readonly secrets?: readonly string[]
  /** The box's size under `checkPlacement`. */
  readonly resources?: SandboxResources
  /** Explicit tree-relative files to retain before cleanup, on success or failure. */
  readonly outputs?: IsolatedCheckOutputDeclaration
}

/** Where check nodes run in boxes: the run owner's own account. A check node is a step of the
 *  graph, not a judge, so `builderAccounts` is optional and never refuses the owner's account. */
export interface GraphCheckPlacement
  extends Omit<DeclaredCheckPlacement, 'builderAccounts' | 'env'> {
  readonly builderAccounts?: DeclaredCheckPlacement['builderAccounts']
  /** The owner's secrets, or a resolver called before each box run so short-lived tokens stay
   *  fresh. Absent: no secrets. */
  readonly env?:
    | Readonly<Record<string, string | undefined>>
    | ((request: {
        readonly node: string
        readonly secrets: readonly string[]
        readonly signal: AbortSignal
      }) => Promise<Readonly<Record<string, string | undefined>>>)
}

type IsolatedCheckCommandResult = Awaited<ReturnType<typeof runSettledCommand>> & {
  /** A private copy of declared outputs captured after an isolated command settled. */
  readonly outputSnapshot?: {
    readonly directory: string
    readonly failures?: Readonly<Record<string, IsolatedCheckOutputFailure>>
    readonly redact?: (bytes: Uint8Array) => Uint8Array
  }
}

/** Evaluator-owned command process in an already isolated workspace.
 * The runner owns process death, egress, and the workspace mapping for evidence paths. */
export interface GraphCheckProcess {
  readonly cwd: string
  /** Exact environment values available to named check bindings. */
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly run: typeof runSettledCommand
  /** Capture declared files when the command's workspace is outside the Runtime process. */
  readonly runWithOutputs?: (
    command: Parameters<typeof runSettledCommand>[0],
    outputs: IsolatedCheckOutputDeclaration,
  ) => Promise<IsolatedCheckCommandResult>
}

/** A check node's settled output. `json` is the last stdout line when it parses as an object. */
export interface GraphCheckOutput {
  readonly pass: boolean
  readonly exitCode: number | null
  /** The last 64 KiB of stdout followed by stderr. */
  readonly output: string
  readonly json?: Record<string, unknown>
  /** Verified artifact references; private recovery coordinates never reach downstream nodes. */
  readonly outputs?: Omit<IsolatedCheckOutputEvidence, 'source'>
}

export interface GraphFromStoredOptions {
  readonly trigger?: Readonly<Record<string, unknown>>
  readonly checks?: Readonly<Record<string, AgentGraph['deliverable']['check'] | GraphCommandCheck>>
}

type CheckBox = Pick<IsolatedCheckBoxEvidence, 'sandboxId' | 'inputDigest'>
const checkBoxSchema = z
  .object({ sandboxId: z.string().min(1), inputDigest: sha256DigestSchema })
  .strict()

const checkObservationSchema = z
  .object({
    startedAt: z.number().int().nonnegative(),
    endedAt: z.number().int().nonnegative().max(8_640_000_000_000_000),
    inputDigest: sha256DigestSchema.nullable(),
    transcriptDigest: sha256DigestSchema,
    grantedMemoryMB: z.number().int().positive().optional(),
    transport: z.enum(['local', 'check-process', 'sandbox']),
  })
  .strict()

interface CommandCheckReceipt {
  readonly version: 1
  readonly key: string
  readonly binding: string
  readonly checkDigest: string
  readonly nodeName: string
  readonly nodeId: string
  readonly attemptId: string
  readonly outputDigest: string
  readonly exitCode: number | null
  readonly output: string
  readonly outputTruncated: boolean
  readonly nativeValid: boolean
  readonly valid: boolean
  /** Optional on historical receipts. Covers the staged input and full redacted check transcript. */
  readonly observation?: z.infer<typeof checkObservationSchema>
  /** Check nodes only: the parsed last stdout line. */
  readonly json?: Record<string, unknown>
  readonly outputs?: IsolatedCheckOutputEvidence
  /** The sandbox and verified staged input of this check attempt, for driver evidence. */
  readonly box?: CheckBox
}

/** Driver-owned journal identity. Worker output never supplies any part of this authority. */
function receiptKey(receipt: Omit<CommandCheckReceipt, 'key'>): string {
  return contentAddress({
    binding: receipt.binding,
    checkDigest: receipt.checkDigest,
    nodeName: receipt.nodeName,
    nodeId: receipt.nodeId,
    attemptId: receipt.attemptId,
    outputDigest: receipt.outputDigest,
  })
}

function isReceipt(value: unknown): value is CommandCheckReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  if (
    row.version !== 1 ||
    ![
      'key',
      'binding',
      'checkDigest',
      'nodeName',
      'nodeId',
      'attemptId',
      'outputDigest',
      'output',
    ].every((key) => typeof row[key] === 'string') ||
    !row.nodeName ||
    !row.nodeId ||
    !row.attemptId ||
    !(row.exitCode === null || Number.isSafeInteger(row.exitCode)) ||
    typeof row.outputTruncated !== 'boolean' ||
    typeof row.nativeValid !== 'boolean' ||
    typeof row.valid !== 'boolean'
  )
    return false
  if (
    row.outputs !== undefined &&
    !isolatedCheckOutputEvidenceSchema.safeParse(row.outputs).success
  )
    return false
  if (row.box !== undefined && !checkBoxSchema.safeParse(row.box).success) return false
  const receipt = value as CommandCheckReceipt
  return (
    receipt.key === receiptKey(receipt) &&
    receipt.valid ===
      (receipt.exitCode === 0 && receipt.nativeValid && receipt.outputs?.status !== 'incomplete')
  )
}

async function appendReceipt(
  file: string,
  workspace: string | undefined,
  receipt: Omit<CommandCheckReceipt, 'key'>,
): Promise<void> {
  await withJsonlFileLock(file, async (canonicalPath) => {
    if (workspace !== undefined && within(workspace, canonicalPath))
      throw new ValidationError(
        'runGraph: command receipt journal resolves inside worker workspace',
      )
    await appendCommittedJsonLine(canonicalPath, { ...receipt, key: receiptKey(receipt) })
  })
}

function within(directory: string, path: string): boolean {
  const offset = relative(directory, path)
  return offset === '' || (!isAbsolute(offset) && offset !== '..' && !offset.startsWith('../'))
}

/** The run's working directory (a loopback Bridge cwd or local CLI workspace) and its driver-owned
 *  run directory, which must lie outside it. */
function localCheckDirectories(options: RunGraphOptions): { cwd: string; runDir: string } {
  const cwd = options.checkProcess
    ? realpathSync(options.checkProcess.cwd)
    : backendWorkspace(options)
  if (!cwd)
    throw new ValidationError(
      'runGraph: command checks require a loopback Bridge or local CLI workspace; provider node binding is unsupported',
    )
  return { cwd, runDir: driverRunDir(options, cwd) }
}

function backendWorkspace(options: RunGraphOptions): string | undefined {
  const backend = options.backend
  if (!backend) return undefined
  const workspace =
    backend.backend === 'bridge'
      ? backend.cwd
      : backend.backend === 'cli-in-place'
        ? backend.workspacePath
        : undefined
  return !workspace ||
    (backend.backend === 'bridge' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(new URL(backend.bridgeUrl).hostname))
    ? undefined
    : realpathSync(workspace)
}

function driverRunDir(options: RunGraphOptions, workspace: string | undefined): string {
  if (!options.runDir)
    throw new ValidationError(
      'runGraph: command checks require a driver-owned runDir outside the workspace',
    )
  mkdirSync(options.runDir, { recursive: true })
  const runDir = realpathSync(options.runDir)
  if (workspace !== undefined && within(workspace, runDir))
    throw new ValidationError('runGraph: command check runDir must be outside the worker workspace')
  return runDir
}

/** Lower a named check onto the local workspace, with evidence in the driver's durable state.
 * The run directory has the same trust boundary as RunContext journals: keep it outside the
 * worker workspace and do not mount it into the worker. A remote Bridge cannot run a host check.
 * Provider validators are refused because their context does not identify the admitted node.
 */
export function bindGraphCommand(
  graph: AgentGraph,
  options: RunGraphOptions,
): { graph: AgentGraph; options: RunGraphOptions } {
  const { command: definition, ...deliverable } = graph.deliverable
  if (!definition) return { graph, options }
  if (options.checkProcess) {
    throw new ValidationError('runGraph: an isolated check process requires explicit check nodes')
  }
  // The command runs inside each leaf and writes the receipt the final check reads. A derive hit
  // runs no leaf, and the command bound here never reaches the node's key.
  const derived = graph.nodes.find((node) => node.derive !== undefined)
  if (derived !== undefined)
    throw new ValidationError(
      `runGraph: derive node ${derived.id} needs a data or caller check; a command check runs in every leaf and a hit runs none`,
    )
  const { command, timeoutMs = 60_000 } = definition
  if (!command.trim() || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new ValidationError(
      'graphFromStored: command check needs a command and positive timeoutMs',
    )
  if (options.makeLeafAgent || holdsCheckNode(graph))
    throw new ValidationError('runGraph: command checks need a backend and no check nodes')
  const { cwd, runDir } = localCheckDirectories(options)
  const file = join(runDir, 'command-checks.jsonl')
  const checkDigest = contentAddress({ command, timeoutMs, cwd })
  const binding = contentAddress({
    graph: { ...graph, deliverable: { ...deliverable, check: undefined } },
    runId: options.runId ?? options.runContext?.runId,
    checkDigest,
  })
  const nodeNames = new Set(graph.nodes.map((node) => node.id))

  // The map is supplied by Runtime's flow finalizer. It contains terminal graph node IDs and
  // outputs, never receipt metadata. Every match must come from this run's driver journal.
  const checkFinal = async (out: unknown): Promise<boolean> => {
    if (!out || typeof out !== 'object' || Array.isArray(out)) return false
    const entries = Object.entries(out)
    if (entries.length === 0 || entries.some(([name]) => !nodeNames.has(name))) return false
    return withJsonlFileLock(file, async (canonicalPath) => {
      if (within(cwd, canonicalPath)) return false
      const latest = new Map<string, CommandCheckReceipt>()
      for await (const raw of readCommittedJsonLines<unknown>(canonicalPath, {
        allowMissing: true,
      })) {
        if (!isReceipt(raw)) return false
        if (raw.binding !== binding || raw.checkDigest !== checkDigest) continue
        latest.set(contentAddress([raw.nodeName, raw.outputDigest]), raw)
      }
      return entries.every(
        ([name, output]) =>
          latest.get(contentAddress([name, contentAddress(output)]))?.valid === true,
      )
    })
  }

  const checkLeaf = async (out: unknown, context: CompletionCheckContext): Promise<boolean> => {
    const node = context.node
    const nodeName = context.profile.name
    if (!node?.nodeId || !node.attemptId || !nodeName || !nodeNames.has(nodeName)) return false
    // Always execute for a fresh leaf. A prior success, even for identical output, never skips
    // this check. gateFactoryOnDeliverable deduplicates only one invocation's exact artifact.
    const outputDigest = contentAddress(out)
    let result: { exitCode: number | null; output: string }
    try {
      result = await defaultRunCommand({ command, cwd, timeoutMs, signal: context.signal })
    } catch (error) {
      // An unavailable check invalidates an earlier identical output too; it cannot inherit
      // a prior success just because the current command did not reach a normal exit.
      result = { exitCode: null, output: error instanceof Error ? error.message : String(error) }
    }
    const bytes = Buffer.from(result.output)
    const limit = 64 * 1024
    const receipt: Omit<CommandCheckReceipt, 'key'> = {
      version: 1,
      binding,
      checkDigest,
      nodeName,
      nodeId: node.nodeId,
      attemptId: node.attemptId,
      outputDigest,
      exitCode: result.exitCode,
      output: bytes.subarray(0, limit).toString('utf8'),
      outputTruncated: bytes.length > limit,
      nativeValid: context.originalVerdict?.valid !== false,
      valid: result.exitCode === 0 && context.originalVerdict?.valid !== false,
    }
    await appendReceipt(file, cwd, receipt)
    return receipt.valid
  }
  return {
    graph: {
      ...graph,
      deliverable: {
        ...deliverable,
        check: (out, context) =>
          context === undefined ? checkFinal(out) : checkLeaf(out, context),
      },
    },
    options,
  }
}

/** The leaves of a flow's check nodes, for `supervise()`'s leaf path. */
export interface GraphCheckNodes {
  /** The check nodes of the run's own flow. */
  readonly names: ReadonlyArray<string>
  readonly leaf: MakeWorkerAgent
  /** The check nodes of the graphs this run's maps edges run per item, at any depth. */
  readonly nestedNames?: ReadonlyArray<string>
  /** The leaf of a check node inside a maps item graph. It runs only a command the run's own
   *  graph holds for a node of that name, so a topology carried by a spawn can never add one. */
  readonly nestedLeaf?: (
    check: GraphCheckNode,
    ...spawn: Parameters<MakeWorkerAgent>
  ) => ReturnType<MakeWorkerAgent>
}

const CHECK_OUTPUT_LIMIT = 64 * 1024
const CHECK_TIMEOUT_MS = 15 * 60_000
const safeNodeFile = /^(?!\.\.?$)[A-Za-z0-9._-]+$/

function tail(text: string): { output: string; truncated: boolean } {
  const bytes = Buffer.from(text)
  return bytes.length <= CHECK_OUTPUT_LIMIT
    ? { output: text, truncated: false }
    : {
        output: bytes.subarray(bytes.length - CHECK_OUTPUT_LIMIT).toString('utf8'),
        truncated: true,
      }
}

function lastJsonObject(stdout: string): Record<string, unknown> | undefined {
  const line = stdout.trimEnd().split('\n').at(-1)?.trim()
  if (!line?.startsWith('{')) return undefined
  try {
    const value: unknown = JSON.parse(line)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** Each settled result a routes spawn carries: its source and its evidence, by node id. */
function evidenceOf(task: unknown): Array<[string, unknown]> {
  if (!task || typeof task !== 'object') return []
  const { from, evidence } = task as { from?: unknown; evidence?: unknown }
  const entries = new Map<string, unknown>()
  if (from && typeof from === 'object' && 'node' in from && 'result' in from)
    entries.set(String((from as { node: unknown }).node), (from as { result: unknown }).result)
  if (evidence && typeof evidence === 'object' && !Array.isArray(evidence))
    for (const [id, result] of Object.entries(evidence)) entries.set(id, result)
  return [...entries]
}

async function writeEvidence(
  directory: string,
  task: unknown,
  trigger: RunGraphOptions['trigger'],
  run: GraphRunFacts | undefined,
): Promise<void> {
  await mkdir(directory, { recursive: true })
  for (const [id, result] of evidenceOf(task)) {
    if (!safeNodeFile.test(id)) throw new ValidationError(`runGraph: evidence node id ${id}`)
    await writeFile(join(directory, `${id}.json`), `${JSON.stringify(result)}\n`)
  }
  await mkdir(join(directory, '_input'), { recursive: true })
  await writeFile(
    join(directory, '_input', 'task.json'),
    canonicalCandidateBytes({
      task,
      ...(trigger === undefined ? {} : { trigger }),
      ...(run === undefined ? {} : { run }),
    }),
  )
}

async function readSecrets(
  names: readonly string[] | undefined,
  environment: Readonly<Record<string, string | undefined>>,
  node: string,
): Promise<Record<string, string>> {
  const secrets: Record<string, string> = {}
  for (const name of names ?? []) {
    const value = environment[name]
    if (!value) throw new ValidationError(`runGraph: check node ${node} needs secret ${name}`)
    secrets[name] = value
  }
  return secrets
}

/** Run one check node's command locally, in the run's working directory. */
async function runLocalCheck(
  check: GraphCheckNode,
  cwd: string,
  evidence: string,
  signal: AbortSignal,
  secrets: Record<string, string>,
  retention?: IsolatedCheckOutputOptions,
  checkProcess?: GraphCheckProcess,
): Promise<CheckExecution> {
  const prior = new Map(
    await Promise.all(
      (retention?.paths ?? []).map(
        async (path) =>
          [
            path,
            await lstat(join(cwd, path), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error
              return undefined
            }),
          ] as const,
      ),
    ),
  )
  const inputDigest = canonicalCandidateDigest(await scanMaterializedWorkspaceManifest(evidence))
  const timeoutMs = check.timeoutMs ?? CHECK_TIMEOUT_MS
  const command: Parameters<typeof runSettledCommand>[0] = {
    command: '/bin/sh',
    args: ['-c', check.command],
    cwd,
    timeoutMs,
    signal,
    env: {
      ...secrets,
      GRAPH_EVIDENCE: evidence,
      GRAPH_INPUT: join(evidence, '_input', 'task.json'),
    },
  }
  const result: IsolatedCheckCommandResult =
    check.outputs && checkProcess?.runWithOutputs
      ? await checkProcess.runWithOutputs(command, check.outputs)
      : await (checkProcess?.run ?? runSettledCommand)(command)
  const timedOut = result.timedOut ? `\n[check timed out after ${timeoutMs} ms]` : ''
  const snapshot = result.outputSnapshot
  const readOutput = localCheckOutputReader(snapshot?.directory ?? cwd, snapshot?.failures)
  const redactSnapshot = snapshot?.redact
  const captureOptions =
    retention && redactSnapshot
      ? {
          ...retention,
          redact: (bytes: Uint8Array) => redactSnapshot(retention.redact?.(bytes) ?? bytes),
        }
      : retention
  const captured = captureOptions
    ? await retainIsolatedCheckOutputs(
        captureOptions,
        inputDigest,
        async (path, maxBytes, signal) => {
          const before = snapshot ? undefined : prior.get(path)
          if (before) {
            const after = await lstat(join(cwd, path), { bigint: true })
            if (
              (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).every(
                (key) => before[key] === after[key],
              )
            )
              throw new Error('Declared local check output was not changed by this command')
          }
          return readOutput(path, maxBytes, signal)
        },
      )
    : undefined
  const outputs =
    captured?.status === 'incomplete'
      ? { ...captured, source: { kind: 'local' as const, path: cwd } }
      : captured
  return {
    exitCode: result.timedOut ? null : result.exitCode,
    inputDigest,
    stdout: result.stdout,
    output: result.stdout + result.stderr + timedOut,
    ...(outputs && { outputs }),
  }
}

interface CheckExecution {
  grantedMemoryMB?: number
  inputDigest?: string
  exitCode: number | null
  stdout: string
  output: string
  nativeValid?: boolean
  outputs?: IsolatedCheckOutputEvidence
  box?: CheckBox
}

/** Run one check node's command in a fresh box on the check account, as a declared check does. */
async function runBoxCheck(
  check: GraphCheckNode,
  node: string,
  placement: GraphCheckPlacement,
  evidence: string,
  signal: AbortSignal,
  secrets: Record<string, string>,
  outputs?: IsolatedCheckOutputOptions,
): Promise<CheckExecution> {
  const workspaceRoot = await mkdtemp(join(evidence, '..', 'box-'))
  try {
    const tree = join(workspaceRoot, 'tree')
    await mkdir(tree)
    await cp(evidence, join(tree, '_evidence'), { recursive: true })
    const result = await runIsolatedCheck({
      workspaceRoot,
      tree,
      command: [
        '/bin/sh',
        '-c',
        `GRAPH_EVIDENCE="$PWD/_evidence"; GRAPH_INPUT="$GRAPH_EVIDENCE/_input/task.json"; export GRAPH_EVIDENCE GRAPH_INPUT; ${check.command}`,
      ],
      timeoutMs: check.timeoutMs ?? CHECK_TIMEOUT_MS,
      maxOutputBytes: 16 * CHECK_OUTPUT_LIMIT,
      env: secrets,
      signal,
      ...(outputs && { outputs }),
      box: {
        client: placement.client,
        // Not consulted for an owner step; carried only because judges require it.
        builderAccounts: placement.builderAccounts ?? ['run-owner'],
        ownerStep: true,
        environment: check.environment as string,
        ...(check.egress === undefined ? {} : { egress: check.egress }),
        ...(check.runtime === undefined ? {} : { runtime: check.runtime }),
        ...(check.resources === undefined ? {} : { resources: check.resources }),
      },
    })
    const box = result.box && {
      sandboxId: result.box.sandboxId,
      inputDigest: result.box.inputDigest,
    }
    const granted = result.box?.memoryMB
    if (result.succeeded)
      return {
        ...(granted === undefined ? {} : { grantedMemoryMB: granted }),
        exitCode: 0,
        stdout: result.value.stdout,
        output: result.value.stdout + result.value.stderr,
        ...(result.outputs && { outputs: result.outputs }),
        ...(box && { box }),
      }
    const stdout = result.stdout ?? ''
    const output = stdout + (result.stderr ?? '')
    const nativeValid = result.reason === 'failed' || result.reason === 'timeout'
    if (result.outputs || nativeValid)
      return {
        exitCode: result.exitCode ?? null,
        stdout,
        output: `${output}\n[check ${result.reason}: ${result.diagnostic}]`,
        nativeValid,
        ...(result.outputs && { outputs: result.outputs }),
        ...(nativeValid && box && { box }),
        ...(granted === undefined ? {} : { grantedMemoryMB: granted }),
      }
    throw new Error(
      redact(`runGraph: check node ${node} box ${result.reason}: ${result.diagnostic}`, secrets),
    )
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true })
  }
}

/** Every resolved secret value becomes `[redacted:NAME]` before output leaves the check. */
function redact(text: string, secrets: Record<string, string>): string {
  return redactBytes(Buffer.from(text), secrets).toString('utf8')
}

function redactBytes(
  bytes: Uint8Array,
  secrets: Record<string, string>,
  maxBytes = Number.MAX_SAFE_INTEGER,
): Buffer {
  let out = Buffer.from(bytes)
  for (const [name, value] of Object.entries(secrets).sort(([, a], [, b]) => b.length - a.length)) {
    const needle = Buffer.from(value)
    const replacement = Buffer.from(`[redacted:${name}]`)
    let length = out.length
    for (let at = out.indexOf(needle); at !== -1; at = out.indexOf(needle, at + needle.length)) {
      length += replacement.length - needle.length
      if (length > maxBytes) throw new Error('Redacted check output exceeds its byte limit')
    }
    if (length === out.length && !out.includes(needle)) continue
    const redacted = Buffer.allocUnsafe(length)
    let start = 0
    let offset = 0
    for (let at = out.indexOf(needle); at !== -1; at = out.indexOf(needle, start)) {
      offset += out.copy(redacted, offset, start, at)
      offset += replacement.copy(redacted, offset)
      start = at + needle.length
    }
    out.copy(redacted, offset, start)
    out = redacted
  }
  return out
}

function checkOutput(receipt: Omit<CommandCheckReceipt, 'key'>): GraphCheckOutput {
  return {
    pass: receipt.valid,
    exitCode: receipt.exitCode,
    output: receipt.output,
    ...(receipt.json === undefined ? {} : { json: receipt.json }),
    ...(receipt.outputs === undefined
      ? {}
      : { outputs: (({ source: _source, ...outputs }) => outputs)(receipt.outputs) }),
  }
}

/** The receipt a run context's journal holds for this binding, as executor evidence. */
async function replayContextReceipt(
  context: NonNullable<RunGraphOptions['runContext']>,
  runId: string,
  binding: string,
  checkDigest: string,
  taskDigest: string,
): Promise<CommandCheckReceipt | undefined> {
  for (const event of (await context.journal.loadTree(runId)) ?? []) {
    if (event.kind !== 'execution-evidence') continue
    const row = ((await context.blobs.get(event.outRef)) as { graphCheckReceipt?: unknown })
      ?.graphCheckReceipt
    if (
      isReceipt(row) &&
      row.binding === binding &&
      row.checkDigest === checkDigest &&
      row.outputDigest === taskDigest
    )
      return row
  }
  return undefined
}

/** A node attempt's journaled settle, so a resumed run never runs a settled command again. */
async function replayCheckReceipt(
  file: string,
  binding: string,
  checkDigest: string,
  taskDigest: string,
): Promise<CommandCheckReceipt | undefined> {
  return withJsonlFileLock(file, async (canonicalPath) => {
    for await (const row of readCommittedJsonLines<unknown>(canonicalPath, {
      allowMissing: true,
    })) {
      if (
        isReceipt(row) &&
        row.binding === binding &&
        row.checkDigest === checkDigest &&
        row.outputDigest === taskDigest
      )
        return row
    }
    return undefined
  })
}

/** A nested check's identity: the node it runs as and the exact command data. */
const nestedCheckKey = (id: string, check: GraphCheckNode): string => contentAddress({ id, check })

/**
 * Bind a flow graph's check nodes. Each spawn of a check node runs its command once and settles
 * `{ pass, exitCode, output, json }` as a usable result, so routes branch on `/pass`. The receipt
 * rides the run's `command-checks.jsonl` beside the command deliverable's, and a node attempt that
 * already holds a receipt replays it instead of running the command again.
 *
 * A maps edge's item graph may hold check nodes too: one deterministic command step per item. They
 * are bound here from the run's own graph and run under the item graph's manager.
 */
export function bindGraphCheckNodes(
  graph: AgentGraph,
  options: RunGraphOptions & Required<Pick<RunGraphOptions, 'journal' | 'runId'>>,
): (GraphCheckNodes & { recoverExecutor?: ExecutorFactory<unknown> }) | undefined {
  const checks = new Map(
    graph.nodes.flatMap((node) => (node.check === undefined ? [] : [[node.id, node.check]])),
  )
  // Check nodes of the graphs maps edges run per item, in the form a spawn carries them.
  const nested = new Map<string, readonly [string, GraphCheckNode]>()
  const assertCheckTopology = (topology: Pick<GraphTopology, 'nodes' | 'edges'>): void => {
    const own = new Set(topology.nodes.flatMap((node) => (node.check ? [node.id] : [])))
    if (own.size === 0) return
    for (const node of topology.nodes)
      if (!safeNodeFile.test(node.id))
        throw new ValidationError(
          `runGraph: node id ${JSON.stringify(node.id)} cannot name an evidence file; use letters, digits, '.', '_' and '-'`,
        )
    for (const edge of topology.edges)
      if (edge.kind === 'maps' && edge.to && own.has(edge.to))
        throw new ValidationError(
          'runGraph: a check node runs from entry, routes or a maps join, not a maps item',
        )
  }
  const collectNested = (topology: Pick<GraphTopology, 'edges'>): void => {
    for (const edge of topology.edges) {
      if (edge.kind !== 'maps' || edge.graph === undefined) continue
      const item = parseGraphSubtaskTopology(edge.graph, { checks: true })
      assertCheckTopology(item)
      for (const node of item.nodes) {
        if (node.check === undefined) continue
        if (item.entry === undefined)
          throw new ValidationError(
            `runGraph: check node ${node.id} is in a maps item graph with no entry; check nodes run in a flow`,
          )
        nested.set(nestedCheckKey(node.id, node.check), [node.id, node.check])
      }
      collectNested(item)
    }
  }
  collectNested(graph)
  if (checks.size === 0 && nested.size === 0) return undefined
  if (checks.size > 0 && graph.entry === undefined)
    throw new ValidationError('runGraph: check nodes run only in a flow graph (one with entry)')
  assertCheckTopology(graph)
  const placement = options.checkPlacement
  const checkProcess = options.checkProcess
  if (placement && checkProcess) {
    throw new ValidationError('runGraph: choose one check process boundary')
  }
  for (const [id, check] of [...checks, ...nested.values()]) {
    const timeoutMs = check.timeoutMs ?? CHECK_TIMEOUT_MS
    if (!check.command.trim() || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
      throw new ValidationError(`runGraph: check node ${id} needs a command and positive timeoutMs`)
    if (placement && !check.environment?.trim())
      throw new ValidationError(`runGraph: check node ${id} needs environment for box placement`)
    if (check.outputs !== undefined) {
      if (!options.checkArtifacts)
        throw new ValidationError(`runGraph: check node ${id} outputs require checkArtifacts`)
      prepareIsolatedCheckOutputs({
        ...check.outputs,
        executionId: 'graph-check-preflight',
        artifacts: options.checkArtifacts,
      })
    }
  }
  const local = placement === undefined ? localCheckDirectories(options) : undefined
  const workspace = local?.cwd ?? backendWorkspace(options)
  // A box placement with a run context and no runDir (a hosted SQL run) keeps its receipts in
  // that context's journal, so whichever worker resumes the run replays them.
  const context = local || options.runDir ? undefined : options.runContext
  const runDir = context ? undefined : (local?.runDir ?? driverRunDir(options, workspace))
  const file = runDir === undefined ? undefined : join(runDir, 'command-checks.jsonl')
  const { runId } = options
  const derived = new Set(graph.nodes.flatMap((node) => (node.derive ? [node.id] : [])))
  const commandLeaf = (
    id: string,
    check: GraphCheckNode,
    judges: 'assignment' | 'task',
    ...[profile, spawn]: Parameters<MakeWorkerAgent>
  ) => {
    const command = { ...check, timeoutMs: check.timeoutMs ?? CHECK_TIMEOUT_MS }
    const checkDigest = contentAddress({ ...command, at: local?.cwd ?? 'box' })
    const transport = local ? (checkProcess ? 'check-process' : 'local') : 'sandbox'
    // The spawn's assignment is stable across a resume, so a settled traversal replays its receipt.
    // A maps item that failed runs again on a resume under the same assignments, so a check inside
    // an item graph is bound to the task it judges as well: the same task replays its receipt, and
    // another task runs the command again.
    const bindingOf = (task: unknown): string =>
      contentAddress({
        runId,
        node: id,
        checkDigest,
        at: spawn?.assignmentId,
        ...(options.trigger === undefined ? {} : { trigger: options.trigger }),
        ...(judges === 'task' ? { task: contentAddress(task) } : {}),
      })
    const executorFactory: ExecutorFactory<unknown> = (spec, context_) => {
      const node = context_.node
      if (!node?.nodeId || !node.attemptId || !spawn)
        throw new ValidationError(`runGraph: check node ${id} ran outside a supervised node`)
      const { nodeId, attemptId } = node
      const retained = retainedExecutorContext(context_)
      const committed = retained?.priorMaterialization
      const trace = createPushTraceSource({ runId: attemptId })
      const declaration = {
        effectiveProfile: spec.profile,
        backend: 'graph-check',
        model: { status: 'unknown' as const, reason: 'check nodes run without a model' },
        execution: { kind: 'graph-check-attempt', id: attemptId },
        materializer: 'graph-check',
        plan: { commandDigest: contentAddress(command), transport },
      }
      let artifact: ExecutorResult<unknown> | undefined
      const settle = (row: CommandCheckReceipt, ms: number, disposition: 'executed' | 'replay') => {
        const receiptDigest = contentAddress(row)
        // The command receipt identifies the original execution. A replay acquires its own
        // attempt binding but never another command, grant or tool call.
        const observation = checkObservationSchema.optional().parse(row.observation)
        const acknowledged = {
          ...declaration,
          execution: { kind: 'graph-check-receipt', id: receiptDigest },
          plan: { ...declaration.plan, transport: observation?.transport ?? 'unreported' },
          ...(observation?.grantedMemoryMB === undefined
            ? {}
            : {
                resources: {
                  status: 'known' as const,
                  memoryMb: observation.grantedMemoryMB,
                  origin: 'reported' as const,
                  observedAt: new Date(observation.endedAt).toISOString(),
                },
              }),
        }
        finalizeRuntimeOwnedPendingExecutor(executor, acknowledged, {
          attemptId,
          binding: { nodeId, checkDigest, disposition, receiptDigest },
          descriptor: { kind: 'graph-check', disposition, checkDigest, receiptDigest },
        })
        const out = checkOutput(row)
        artifact = {
          out,
          outRef: contentAddress(out),
          verdict: { valid: true, score: out.pass ? 1 : 0 },
          spent: {
            iterations: 1,
            tokens: { input: 0, output: 0 },
            tokensKnown: true,
            usd: 0,
            usdKnown: true,
            ms,
          },
        }
        return artifact
      }
      const execute = async (task: unknown, signal: AbortSignal) => {
        const binding = bindingOf(task)
        const attempt = { binding, checkDigest, nodeId, attemptId }
        const taskDigest = contentAddress(task)
        const prior = file
          ? await replayCheckReceipt(file, binding, checkDigest, taskDigest)
          : await replayContextReceipt(context!, runId, binding, checkDigest, taskDigest)
        // A later attempt can commit a receipt without replacing the node's unknown profile.
        // Its binding has the same authority to prevent a second command.
        const digest = prior && contentAddress(prior)
        const changed =
          committed?.status === 'known'
            ? committed.execution.kind !== 'graph-check-receipt' ||
              committed.execution.id !== digest
            : retained
                ?.readPriorBindings?.()
                .some(
                  (entry) =>
                    entry.status === 'known' &&
                    (!prior ||
                      entry.descriptor.kind !== 'graph-check' ||
                      entry.descriptor.receiptDigest !== digest),
                )
        if (changed)
          throw new ValidationError('runGraph: committed check receipt is missing or changed')
        if (prior) return settle(prior, 0, 'replay')
        const started = Date.now()
        let ran: Awaited<ReturnType<typeof runLocalCheck>>
        let staged: string | undefined
        let secrets: Record<string, string>
        try {
          const box = placement as GraphCheckPlacement
          const localEnv = checkProcess ? (checkProcess.env ?? {}) : process.env
          secrets = await readSecrets(
            local ? check.secrets?.filter((name) => localEnv[name]) : check.secrets,
            local
              ? localEnv
              : typeof box.env === 'function'
                ? await box.env({ node: id, secrets: check.secrets ?? [], signal })
                : (box.env ?? {}),
            id,
          )
          const retention = check.outputs && {
            ...check.outputs,
            executionId: binding,
            artifacts: options.checkArtifacts!,
            redact: (bytes: Uint8Array) => redactBytes(bytes, secrets, check.outputs!.maxFileBytes),
          }
          staged = runDir ? undefined : await mkdtemp(join(tmpdir(), 'graph-check-'))
          const evidence = join(
            runDir ?? (staged as string),
            'graph-evidence',
            contentAddress(attempt).slice('sha256:'.length, 'sha256:'.length + 24),
          )
          // A derive node's result replays in other runs, so its command never sees this one.
          const run =
            judges === 'assignment' && derived.has(id)
              ? undefined
              : await graphRunFacts(options.journal, options.runId, node)
          await writeEvidence(evidence, task, options.trigger, run)
          ran = local
            ? await runLocalCheck(
                check,
                local.cwd,
                evidence,
                signal,
                secrets,
                retention,
                checkProcess,
              )
            : await runBoxCheck(
                check,
                id,
                placement as GraphCheckPlacement,
                evidence,
                signal,
                secrets,
                retention,
              )
        } catch (error) {
          trace.record({
            toolName: 'graph-check',
            callId: attemptId,
            startedAt: started,
            endedAt: Date.now(),
            args: { checkDigest, binding, transport },
            status: 'error',
            error: 'check failed before receipt',
          })
          throw error
        } finally {
          if (staged) await rm(staged, { recursive: true, force: true })
        }
        const transcript = redact(ran.output, secrets)
        const { output, truncated } = tail(transcript)
        const observation = checkObservationSchema.parse({
          transport,
          startedAt: started,
          endedAt: Date.now(),
          inputDigest: ran.inputDigest ?? ran.box?.inputDigest ?? ran.outputs?.inputDigest ?? null,
          transcriptDigest: contentAddress(transcript),
          ...(ran.grantedMemoryMB === undefined ? {} : { grantedMemoryMB: ran.grantedMemoryMB }),
        })
        const json = lastJsonObject(redact(ran.stdout, secrets))
        const receipt: Omit<CommandCheckReceipt, 'key'> = {
          version: 1,
          ...attempt,
          observation,
          nodeName: id,
          outputDigest: taskDigest,
          exitCode: ran.exitCode,
          output,
          outputTruncated: truncated,
          nativeValid: ran.nativeValid !== false,
          valid:
            ran.exitCode === 0 && ran.nativeValid !== false && ran.outputs?.status !== 'incomplete',
          ...(json === undefined ? {} : { json }),
          ...(ran.outputs === undefined ? {} : { outputs: ran.outputs }),
          ...(ran.box === undefined ? {} : { box: ran.box }),
        }
        const row = { ...receipt, key: receiptKey(receipt) }
        trace.record({
          toolName: 'graph-check',
          callId: attemptId,
          startedAt: started,
          endedAt: observation.endedAt,
          args: { checkDigest, binding, transport, inputDigest: observation.inputDigest },
          status: receipt.valid ? 'ok' : 'error',
          ...(ran.exitCode === null ? {} : { exitCode: ran.exitCode }),
          result: {
            receiptDigest: contentAddress(row),
            transcriptDigest: observation.transcriptDigest,
            outputTruncated: truncated,
          },
        })
        // Without an evidence channel the settle itself is still journaled and replayed.
        if (file) await appendReceipt(file, workspace, receipt)
        else await retained?.onEvidence?.({ graphCheckReceipt: row })
        return settle(row, Date.now() - started, 'executed')
      }
      const executor: Executor<unknown> = attestRuntimeOwnedNoProviderDispatch({
        runtime: 'graph-check',
        traceSource: () => trace.source,
        execute,
        // A recovered check replays its receipt, or runs the idempotent command again.
        recover: execute,
        async teardown() {
          return { destroyed: true }
        },
        resultArtifact() {
          if (!artifact) throw new ValidationError(`runGraph: check node ${id} has not settled`)
          return artifact
        },
      })
      return attestRuntimeOwnedPendingExecutor(executor, 'graph-check', declaration, {
        attemptId,
        binding: { nodeId, checkDigest },
        descriptor: { kind: 'graph-check', transport },
      })
    }
    const spec = {
      profile,
      harness: null,
      executorFactory: runtimeCheckFactory(executorFactory),
    } satisfies AgentSpec
    return { name: id, act: async () => '', executorSpec: spec }
  }
  const leaf = (...[profile, spawn]: Parameters<MakeWorkerAgent>) => {
    const id = profile.name as string
    const check = checks.get(id)
    if (check === undefined) throw new ValidationError(`runGraph: ${id} is not a check node`)
    return commandLeaf(id, check, 'assignment', profile, spawn)
  }
  const nestedLeaf: NonNullable<GraphCheckNodes['nestedLeaf']> = (check, profile, spawn) => {
    const id = profile.name as string
    if (!nested.has(nestedCheckKey(id, check)))
      throw new ValidationError(
        `runGraph: ${id} is not a check node of a maps item graph this run's graph holds`,
      )
    return commandLeaf(id, check, 'task', profile, spawn)
  }
  const fallback = options.recoverExecutor
  // The host recovers model seats. A command check belongs to this graph and its original assignment.
  const recoverExecutor =
    fallback &&
    registerRetainedExecutorPreparation(
      (spec, context) => fallback(spec, context),
      (input) => {
        const { spawned, profile, task } = input
        if (spawned.runtime !== 'graph-check' || spawned.parent !== runId)
          return prepareRetainedExecutor(fallback, input)
        if (!spawned.parent || !spawned.assignmentId || !profile.name || !checks.has(profile.name))
          throw new ValidationError(`runGraph: cannot reconstruct check assignment ${spawned.id}`)
        const { executorSpec: spec } = leaf(profile, {
          parentNodeId: spawned.parent,
          assignmentId: spawned.assignmentId,
          label: spawned.label,
          budget: spawned.budget,
          task,
        })
        return { spec, factory: spec.executorFactory }
      },
    )
  return {
    names: [...checks.keys()],
    leaf,
    ...(nested.size > 0 && {
      nestedNames: [...new Set([...nested.values()].map(([id]) => id))],
      nestedLeaf,
    }),
    ...(recoverExecutor && { recoverExecutor }),
  }
}
