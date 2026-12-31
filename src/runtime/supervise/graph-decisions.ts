/**
 * A gate's question and its one answer, kept in the run directory so any process can answer it: a
 * terminal, a web page, a phone webhook. Runtime writes one `.request.json` per gate visit of a run
 * when its flow reaches the gate, and the first outcome published beside it stands, whoever wrote
 * it: a person, the caller's `decideGate`, the gate's own default when it is due, or the end of the
 * run. An answer written while no process holds the run is read when the run resumes.
 */

import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { contentAddress } from '../../durable/content-address'
import { ValidationError } from '../../errors'
import type {
  GateDecision,
  GateRequest,
  RouteGate,
} from '../../mcp/tools/coordination-route-contracts'
import { checkedGateDecision } from '../../mcp/tools/coordination-route-match'
import type { CorpusRecord } from '../personify/wave-types'
import { sleep } from '../util'
import {
  assertNoSymlinkDescendant,
  publishExclusiveDurableFileAsync,
  removeRunFileAsync,
  writeAtomicDurableFileAsync,
} from './durable-file'
import type { RunGraphOptions } from './graph'

/** The one decision a gate visit has, and when it was recorded. */
export interface GateAnswer {
  readonly decision: GateDecision
  readonly at: string
}

/** One visit of one run to a gate: what `answerGate` addresses. Runs may share a directory. */
export interface GateVisit {
  readonly runId: string
  readonly gate: string
  readonly visit: number
}

/** How a gate visit ended: answered, or closed because its run ended first. Neither while open. */
export interface GateOutcome {
  readonly answer?: GateAnswer
  /** When the run ended with nobody having answered. Resuming that run opens the question again. */
  readonly closedAt?: string
  /** When a resumed run did not come back to this question as it was asked, because the graph or an
   *  input changed. Nothing follows an answer to it; one given before stays in `answer`. */
  readonly unusedSince?: string
}

/** One gate visit a run has asked, open while it has neither an `answer` nor `closedAt`. */
export interface AskedGate extends GateOutcome {
  readonly runId: string
  readonly request: GateRequest
  readonly askedAt: string
}

const ANSWER_POLL_MS = 250
const REQUEST_SUFFIX = '.request.json'

const decisionsDir = (runDir: string): string => join(runDir, 'gate-decisions')
// `@` never survives the encoding, so two visits cannot share a name.
const visitName = ({ runId, gate, visit }: GateVisit): string =>
  `${encodeURIComponent(runId)}@${encodeURIComponent(gate)}@${visit}`
const requestFile = (visit: GateVisit): string => `${visitName(visit)}${REQUEST_SUFFIX}`
const outcomeFile = (visit: GateVisit): string => `${visitName(visit)}.outcome.json`
const unusedFile = (visit: GateVisit): string => `${visitName(visit)}.unused.json`

function readRecord<T>(runDir: string, file: string): T | undefined {
  const path = join(decisionsDir(runDir), file)
  assertNoSymlinkDescendant(runDir, path, 'gate decision')
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const readOutcome = (runDir: string, visit: GateVisit): GateOutcome | undefined =>
  readRecord<GateOutcome>(runDir, outcomeFile(visit))
const readUnused = (runDir: string, visit: GateVisit): GateOutcome | undefined =>
  readRecord<GateOutcome>(runDir, unusedFile(visit))

const recordText = (record: unknown): string => `${JSON.stringify(record, null, 2)}\n`

/** Publish `record` unless one is already there, and return the one that stands. */
async function publishFirst<T>(runDir: string, file: string, record: T): Promise<T> {
  const directory = decisionsDir(runDir)
  assertNoSymlinkDescendant(runDir, directory, 'gate decision')
  mkdirSync(directory, { recursive: true })
  await publishExclusiveDurableFileAsync(join(directory, file), recordText(record), { mode: 0o600 })
  return readRecord<T>(runDir, file) as T
}

/** Every gate visit asked in this directory, oldest first, each with its outcome once it has one. */
export function readGateDecisions(runDir: string): AskedGate[] {
  let files: string[]
  try {
    files = readdirSync(decisionsDir(runDir))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return files
    .filter((file) => file.endsWith(REQUEST_SUFFIX))
    .map((file) => {
      const asked = readRecord<AskedGate>(runDir, file) as AskedGate
      const visit = { runId: asked.runId, ...asked.request }
      return { ...asked, ...readOutcome(runDir, visit), ...readUnused(runDir, visit) }
    })
    .sort((a, b) => (a.askedAt < b.askedAt ? -1 : a.askedAt > b.askedAt ? 1 : 0))
}

/** The visits that still wait for a person: those of `runId`, or of every run in the directory. */
export const openGates = (runDir: string, runId?: string): AskedGate[] =>
  readGateDecisions(runDir).filter(
    (asked) =>
      asked.answer === undefined &&
      asked.closedAt === undefined &&
      asked.unusedSince === undefined &&
      (runId === undefined || asked.runId === runId),
  )

/** Close what a run left open when it ended, so that nobody is told a later answer took effect. */
export async function closeGates(runDir: string, runId: string): Promise<void> {
  for (const { request } of openGates(runDir, runId)) {
    const closed = { closedAt: new Date().toISOString() }
    await publishFirst<GateOutcome>(runDir, outcomeFile({ runId, ...request }), closed)
  }
}

/** Set a question aside that its run did not come back to. An answer to it stays on record. */
export async function shelveGate(runDir: string, visit: GateVisit): Promise<void> {
  if (readRecord(runDir, requestFile(visit)) === undefined) return
  await publishFirst<GateOutcome>(runDir, unusedFile(visit), {
    unusedSince: new Date().toISOString(),
  })
}

/** Take a question up again that an earlier resume had set aside: the run came back to it. */
export async function takeUpGate(runDir: string, visit: GateVisit): Promise<void> {
  if (readUnused(runDir, visit) !== undefined)
    await removeRunFileAsync(join(decisionsDir(runDir), unusedFile(visit)))
}

/**
 * Answer one gate visit from any process that can write the run directory. The first outcome stands:
 * `accepted` is false when a different answer, the default included, was recorded before this one,
 * when the run had ended (`closedAt`) or when it no longer asks this (`unusedSince`); the outcome
 * returned is always the one on record. `runId` is the run it is filed under, which may not be the
 * one now in the directory (`readRunState(runDir).runId`).
 * Repeating the same answer is accepted again. A visit the run never asked, or an answer outside its
 * choices, throws `ValidationError`. An accepted answer is recorded, not yet acted on: a run that no
 * process holds follows it when it resumes.
 */
export async function answerGate(
  runDir: string,
  visit: GateVisit,
  decision: GateDecision,
): Promise<{ readonly accepted: boolean; readonly runId: string } & GateOutcome> {
  const asked = readRecord<AskedGate>(runDir, requestFile(visit))
  if (asked === undefined)
    throw new ValidationError(
      `answerGate: run '${visit.runId}' has not asked gate '${visit.gate}' visit ${visit.visit}`,
    )
  const checked = checkedGateDecision(decision, asked.request.choices)
  if (typeof checked === 'string') throw new ValidationError(`answerGate: ${checked}`)
  if ('defaulted' in checked)
    throw new ValidationError('answerGate: only Runtime records a default as unanswered')
  const { runId } = asked
  const unused = readUnused(runDir, visit)
  if (unused !== undefined)
    return { accepted: false, runId, ...readOutcome(runDir, visit), ...unused }
  const standing = await publishFirst<GateOutcome>(runDir, outcomeFile(visit), {
    answer: { decision: checked, at: new Date().toISOString() },
  })
  // Both sides are `checkedGateDecision` output, so equal decisions are equal text.
  const accepted = JSON.stringify(standing.answer?.decision) === JSON.stringify(checked)
  return { accepted, runId, ...standing }
}

/**
 * Ask one gate visit through every channel the run has, and return the answer that stands: the
 * run directory's record, the caller's `decideGate`, or the gate's default once it is due. The
 * default is due `afterMs` after the visit was first asked, however often the run restarted since.
 * Returns undefined when `signal` aborts first.
 */
export function gateAsker({
  gates,
  decideGate,
  runDir,
  runId,
  now,
}: {
  readonly gates: ReadonlyArray<RouteGate>
  readonly decideGate: RunGraphOptions['decideGate']
  readonly runDir: string | undefined
  readonly runId: string
  readonly now: () => number
}): (
  request: GateRequest,
  askedAt: number,
  signal?: AbortSignal,
) => Promise<GateDecision | undefined> {
  // The caller's `decideGate` hears of one gate at a time: two prompts open on one terminal would
  // both take the line typed for the first.
  let callerFree: Promise<unknown> = Promise.resolve()
  return async (bare, reachedAt, signal) => {
    if (signal?.aborted) return undefined
    const visit: GateVisit = { runId, ...bare }
    const prior =
      runDir === undefined ? undefined : readRecord<AskedGate>(runDir, requestFile(visit))
    const askedAt = prior?.askedAt ?? new Date(reachedAt).toISOString()
    const fallback = gates.find(({ id }) => id === bare.gate)?.default
    const dueAt =
      fallback === undefined ? Number.POSITIVE_INFINITY : Date.parse(askedAt) + fallback.afterMs
    const request: GateRequest =
      fallback === undefined
        ? bare
        : { ...bare, default: { choice: fallback.choice, at: new Date(dueAt).toISOString() } }
    if (runDir !== undefined) {
      if (prior !== undefined && prior.request.digest !== bare.digest)
        throw new ValidationError(
          `gate '${bare.gate}' visit ${bare.visit} of run '${runId}' was asked another question in ` +
            'this directory, so its answer cannot be used; start the graph under a new run id',
        )
      const asks: AskedGate = { runId, request, askedAt }
      if (prior === undefined) await publishFirst(runDir, requestFile(visit), asks)
      const standing = readOutcome(runDir, visit)
      if (standing?.answer !== undefined) return standing.answer.decision
      // The graph's default changed since: show the one this run will take, and when.
      if (prior !== undefined && recordText(prior.request.default) !== recordText(request.default))
        await writeAtomicDurableFileAsync(
          join(decisionsDir(runDir), requestFile(visit)),
          recordText(asks),
          { mode: 0o600 },
        )
      // The run is held again, so a question that an earlier end of it closed is open once more.
      if (standing !== undefined)
        await removeRunFileAsync(join(decisionsDir(runDir), outcomeFile(visit)))
    }
    const answered = new AbortController()
    const over = AbortSignal.any([answered.signal, ...(signal === undefined ? [] : [signal])])
    const recordedOrDue = async (): Promise<GateDecision | undefined> => {
      while (true) {
        const recorded = runDir === undefined ? undefined : readOutcome(runDir, visit)?.answer
        if (recorded !== undefined) return recorded.decision
        if (over.aborted) return undefined
        const left = dueAt - now()
        if (fallback !== undefined && left <= 0)
          return { kind: 'choose', choice: fallback.choice, by: 'default', defaulted: true }
        await sleep(Math.min(ANSWER_POLL_MS, left), over)
      }
    }
    const elsewhere = recordedOrDue()
    const earlier = callerFree
    const caller = earlier.then(() =>
      over.aborted || decideGate === undefined ? undefined : decideGate(request, over),
    )
    callerFree = earlier.then(() => Promise.race([caller.catch(() => undefined), aborted(over)]))
    // A caller with no answer of its own leaves the visit to the other channels, when it has any.
    const othersAnswer = runDir !== undefined || fallback !== undefined
    let decision: GateDecision | undefined
    try {
      decision = await Promise.race([
        elsewhere,
        caller.then((said) => (said === undefined && othersAnswer ? elsewhere : said)),
      ])
    } finally {
      answered.abort()
    }
    if (runDir === undefined || decision === undefined) return decision
    // An answer the flow will refuse is not recorded.
    const checked = checkedGateDecision(decision, bare.choices)
    if (typeof checked === 'string') return decision
    const answer = { decision: checked, at: new Date(now()).toISOString() }
    return (await publishFirst<GateOutcome>(runDir, outcomeFile(visit), { answer })).answer
      ?.decision
  }
}

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })

/**
 * What the next run of a loop can learn from a settled one, as corpus records under `area: loop`.
 * Each decision a person made is one record with the note they left; `learned` holds the claims the
 * loop's own agents wrote. A person's word ranks first when the corpus is read. A default nobody
 * answered yields none: it says nothing about what the person wants. Append the records to a
 * `Corpus`, and give the next run `await corpus.query({ area: loop, limit })` as trigger data.
 */
export function loopLessons({
  loop,
  runId,
  settledAt,
  asked,
  learned = [],
}: {
  readonly loop: string
  readonly runId: string
  readonly settledAt: string
  readonly asked: ReadonlyArray<AskedGate>
  readonly learned?: ReadonlyArray<string>
}): CorpusRecord[] {
  const record = (
    claim: string,
    confidence: number,
    producedAt: string,
    source: { readonly tags: string[]; readonly kind: string; readonly uri: string },
  ): CorpusRecord => ({
    schemaVersion: '1.0.0',
    id: contentAddress({ loop, uri: source.uri, claim }),
    runId,
    producedAt,
    area: loop,
    claim,
    tags: source.tags,
    confidence,
    evidence: [{ kind: source.kind, uri: source.uri }],
  })
  const decided = asked.flatMap(({ request, answer, runId: askedBy }) => {
    if (answer === undefined || askedBy !== runId) return []
    const { decision } = answer
    if (decision.kind === 'choose' && decision.defaulted === true) return []
    const chose = decision.kind === 'choose' ? `chose "${decision.choice}"` : 'stopped the run'
    const why = decision.note ?? (decision.kind === 'stop' ? decision.reason : undefined)
    return record(
      `Asked "${request.question}", ${decision.by} ${chose}${why === undefined ? '.' : `: ${why}`}`,
      1,
      answer.at,
      {
        tags: [`gate:${request.gate}`],
        kind: 'gate-decision',
        uri: `${runId}/gate:${request.gate}#${request.visit}`,
      },
    )
  })
  return [
    ...decided,
    ...learned.map((claim) =>
      record(claim, 0.5, settledAt, { tags: ['learned'], kind: 'run', uri: runId }),
    ),
  ]
}
