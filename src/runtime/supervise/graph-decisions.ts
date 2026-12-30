/**
 * A gate's question and its one answer, kept in the run directory so any process can answer it: a
 * terminal, a web page, a phone webhook. Runtime writes `gate-decisions/<gate>.<visit>.request.json`
 * when a flow reaches the gate, and the first answer published beside it stands, whoever wrote it:
 * a person, the caller's `decideGate`, or the gate's own default at its deadline. An answer written
 * while no process holds the run is read when the run resumes.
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
import { assertNoSymlinkDescendant, publishExclusiveDurableFileAsync } from './durable-file'
import type { RunGraphOptions } from './graph'

/** The one decision a gate visit has, and when it was recorded. */
export interface GateAnswer {
  readonly decision: GateDecision
  readonly at: string
}

/** One gate visit of a run, open while `answer` is absent. */
export interface AskedGate {
  readonly request: GateRequest
  readonly askedAt: string
  readonly answer?: GateAnswer
}

const ANSWER_POLL_MS = 250
const REQUEST_SUFFIX = '.request.json'

const decisionsDir = (runDir: string): string => join(runDir, 'gate-decisions')
const visitName = (gate: string, visit: number): string => `${encodeURIComponent(gate)}.${visit}`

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

const readAnswer = (runDir: string, gate: string, visit: number): GateAnswer | undefined =>
  readRecord<GateAnswer>(runDir, `${visitName(gate, visit)}.answer.json`)

/** Publish `record` unless one is already there, and return the one that stands. */
async function publishFirst<T>(runDir: string, file: string, record: T): Promise<T> {
  const directory = decisionsDir(runDir)
  assertNoSymlinkDescendant(runDir, directory, 'gate decision')
  mkdirSync(directory, { recursive: true })
  const text = `${JSON.stringify(record, null, 2)}\n`
  await publishExclusiveDurableFileAsync(join(directory, file), text, { mode: 0o600 })
  return readRecord<T>(runDir, file) as T
}

/** Every gate visit this run has asked, oldest first, each with its answer once it has one. */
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
      const answer = readAnswer(runDir, asked.request.gate, asked.request.visit)
      return answer === undefined ? asked : { ...asked, answer }
    })
    .sort((a, b) => (a.askedAt < b.askedAt ? -1 : a.askedAt > b.askedAt ? 1 : 0))
}

/**
 * Answer one gate visit from any process that can write the run directory. The first answer stands:
 * `accepted` is false when a different one, the default included, was recorded before this one, and
 * `answer` is always the one the run follows. Repeating the same answer is accepted again. A visit
 * the run never asked, or an answer outside its choices, throws `ValidationError`. An accepted
 * answer is recorded, not yet acted on: a run no process holds follows it when it resumes.
 */
export async function answerGate(
  runDir: string,
  visit: { readonly gate: string; readonly visit: number },
  decision: GateDecision,
): Promise<{ readonly accepted: boolean; readonly answer: GateAnswer }> {
  const name = visitName(visit.gate, visit.visit)
  const asked = readRecord<AskedGate>(runDir, `${name}${REQUEST_SUFFIX}`)
  if (asked === undefined)
    throw new ValidationError(
      `answerGate: this run has not asked gate '${visit.gate}' visit ${visit.visit}`,
    )
  const checked = checkedGateDecision(decision, asked.request.choices)
  if (typeof checked === 'string') throw new ValidationError(`answerGate: ${checked}`)
  if ('defaulted' in checked)
    throw new ValidationError('answerGate: only Runtime records a default as unanswered')
  const answer = await publishFirst<GateAnswer>(runDir, `${name}.answer.json`, {
    decision: checked,
    at: new Date().toISOString(),
  })
  return { accepted: contentAddress(answer.decision) === contentAddress(checked), answer }
}

/**
 * Ask one gate visit through every channel the run has, and return the answer that stands: the
 * run directory's record, the caller's `decideGate`, or the gate's default once it is due. The
 * default is due `afterMs` after the visit was first asked, however often the run restarted since.
 */
export function gateAsker({
  gates,
  decideGate,
  runDir,
  now,
}: {
  readonly gates: ReadonlyArray<RouteGate>
  readonly decideGate: RunGraphOptions['decideGate']
  readonly runDir: string | undefined
  readonly now: () => number
}): (request: GateRequest, askedAt: number, signal?: AbortSignal) => Promise<GateDecision> {
  return async (bare, reachedAt, signal) => {
    const { gate, visit, choices } = bare
    const name = visitName(gate, visit)
    const prior =
      runDir === undefined
        ? undefined
        : readRecord<AskedGate>(runDir, `${name}${REQUEST_SUFFIX}`)
    const askedAt = prior?.askedAt ?? new Date(reachedAt).toISOString()
    const fallback = gates.find(({ id }) => id === gate)?.default
    const dueAt =
      fallback === undefined ? Number.POSITIVE_INFINITY : Date.parse(askedAt) + fallback.afterMs
    const request: GateRequest =
      fallback === undefined
        ? bare
        : { ...bare, default: { choice: fallback.choice, at: new Date(dueAt).toISOString() } }
    if (runDir !== undefined) {
      if (prior === undefined)
        await publishFirst<AskedGate>(runDir, `${name}${REQUEST_SUFFIX}`, { request, askedAt })
      const standing = readAnswer(runDir, gate, visit)
      if (standing !== undefined) return standing.decision
    }
    const waiting = new AbortController()
    const recordedOrDue = async (): Promise<GateDecision> => {
      while (!waiting.signal.aborted && signal?.aborted !== true) {
        const recorded = runDir === undefined ? undefined : readAnswer(runDir, gate, visit)
        if (recorded !== undefined) return recorded.decision
        const left = dueAt - now()
        if (fallback !== undefined && left <= 0)
          return { kind: 'choose', choice: fallback.choice, by: 'default', defaulted: true }
        await sleep(Math.min(ANSWER_POLL_MS, left), waiting.signal)
      }
      return new Promise(() => undefined)
    }
    try {
      const decision = await Promise.race([
        ...(runDir === undefined && fallback === undefined ? [] : [recordedOrDue()]),
        ...(decideGate === undefined ? [] : [decideGate(request)]),
      ])
      // An answer the flow will refuse is not recorded: the visit stays open for a valid one.
      if (runDir === undefined || typeof checkedGateDecision(decision, choices) === 'string')
        return decision
      const answer = { decision, at: new Date(now()).toISOString() }
      return (await publishFirst<GateAnswer>(runDir, `${name}.answer.json`, answer)).decision
    } finally {
      waiting.abort()
    }
  }
}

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
  const decided = asked.flatMap(({ request, answer }) => {
    if (answer === undefined) return []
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
        uri: `${runId}/${visitName(request.gate, request.visit)}`,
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
