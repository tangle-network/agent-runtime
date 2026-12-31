import { randomBytes } from 'node:crypto'
import type { EventBus } from '../../runtime/supervise/event-bus'
import type { CoordinationToolsOptions } from './coordination-contracts'
import type { CoordinationEvent } from './coordination-events'
import { level, str, urgency, urgencyPriority } from './coordination-input'
import type {
  QuestionDecision,
  QuestionEscalationOutcome,
  QuestionEscalationRecord,
  QuestionInput,
  QuestionRecord,
} from './coordination-questions'

const statusAfter = (decision: QuestionDecision): QuestionRecord['status'] =>
  decision.kind === 'answer' ? 'answered' : decision.kind === 'defer' ? 'deferred' : 'escalated'

export function createQuestionLedger({
  opts,
  bus,
}: {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
}) {
  const questions: QuestionRecord[] = [...(opts.priorQuestions ?? [])]
  const questionPolicy = opts.questionPolicy ?? 'auto'

  // Never a count: a count starts again with the process, and an answer to the question it named
  // before would then reach another one. No two managers or processes draw the same id.
  const newQuestionId = (from: string): string => `${from}:q-${randomBytes(8).toString('hex')}`

  /** Raise a question. It joins `questions` through `listQuestion`, once the log holds it. */
  const raiseQuestion = async (
    raw: QuestionInput,
    decision?: QuestionDecision,
  ): Promise<QuestionRecord> => {
    const effectiveDecision =
      decision ??
      (questionPolicy === 'bubble'
        ? ({
            kind: 'escalate',
            to: 'parent',
            reason: 'question policy bubbled to parent',
          } as const)
        : undefined)
    const from = str(raw.from, 'from')
    const question: QuestionRecord = {
      id: newQuestionId(from),
      from,
      ...(raw.askedAs ? { askedAs: raw.askedAs } : {}),
      level: level(raw.level),
      question: str(raw.question, 'question'),
      reason: str(raw.reason, 'reason'),
      ...(raw.options ? { options: raw.options } : {}),
      urgency: urgency(raw.urgency),
      status: effectiveDecision === undefined ? 'open' : statusAfter(effectiveDecision),
      openedAt: Date.now(),
      ...(effectiveDecision ? { decision: effectiveDecision } : {}),
    }
    await bus.publish(
      { type: 'question', question },
      { priority: urgencyPriority(question.urgency) },
    )
    return question
  }
  /** Runs between the log and the product's hook: from here on the question can be answered. */
  const listQuestion = (question: QuestionRecord): void => {
    if (!questions.some((known) => known.id === question.id)) questions.push(question)
  }
  /** The refusal every `answer_question` path returns for an id this manager has no question for.
   *  A THROW here reaches the manager as a transport error with no vocabulary it can act on, and
   *  this is the verb the `no-parent` guidance tells it to use — so it names the condition. */
  const unknownQuestion = (questionId: string) => ({
    error: 'unknown-question' as const,
    reason: `this manager has no question with the id ${JSON.stringify(questionId)}; call list_questions for the ids you may decide`,
  })
  const decideQuestion = (questionId: string, decision: QuestionDecision): QuestionRecord => {
    const idx = questions.findIndex((q) => q.id === questionId)
    if (idx < 0) throw new Error(`unknown questionId ${JSON.stringify(questionId)}`)
    const prior = questions[idx] as QuestionRecord
    const next: QuestionRecord = { ...prior, status: statusAfter(decision), decision }
    questions[idx] = next
    return next
  }
  /** Record a decision that sends the worker nothing, so a restarted manager still knows it. */
  const recordDecision = async (
    questionId: string,
    decision: Exclude<QuestionDecision, { readonly kind: 'answer' }>,
  ): Promise<QuestionRecord> => {
    await bus.publish({ type: 'question-decision', questionId, decision }, { queue: false })
    return decideQuestion(questionId, decision)
  }
  // ── ask_parent, and the honest answer when nothing is above ───────────────────
  //
  // A manager that escalates a BLOCKING question and reads a bare receipt waits for an answer. When
  // no parent inbox exists, that wait never ends, and a fail-closed stop policy then refuses every
  // `stop` for the rest of the run — the question is counted as unresolved forever. So the outcome
  // is stated, every time: `queued-for-parent` when something took the question, `no-parent` when
  // nothing did, and in the second case the manager is told it is the last decider.
  const escalations: QuestionEscalationRecord[] = [...(opts.priorEscalations ?? [])]
  const escalate = async (question: QuestionRecord): Promise<QuestionEscalationRecord> => {
    let outcome: QuestionEscalationOutcome
    if (opts.escalateQuestion === undefined) {
      outcome = {
        delivered: false,
        reason:
          'this manager has no parent inbox in this run, so nothing above it can receive the question',
      }
    } else {
      try {
        outcome = await opts.escalateQuestion(question)
      } catch (error) {
        // A broken parent channel is an UNDELIVERED escalation, never a delivered one: reading a
        // throw as success is exactly the silent wait this verb exists to remove.
        outcome = {
          delivered: false,
          reason: `the parent channel refused the question: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }
    const record: QuestionEscalationRecord = Object.freeze({
      questionId: question.id,
      from: question.from,
      urgency: question.urgency,
      delivered: outcome.delivered,
      ...(outcome.delivered ? { to: outcome.to } : { reason: outcome.reason }),
      at: Date.now(),
    })
    escalations.push(record)
    await bus.publish({ type: 'escalation', escalation: record }, { queue: false })
    return record
  }

  const blockingQuestionsForStop = (): QuestionRecord[] => {
    if (questionPolicy === 'auto' || questionPolicy === 'bubble') return []
    return questions.filter((q) => {
      const blocking = q.urgency === 'blocks-step' || q.urgency === 'blocks-run'
      if (!blocking) return false
      if (questionPolicy === 'mustDecide') return q.status === 'open'
      return q.status !== 'answered' && q.status !== 'deferred'
    })
  }

  return {
    questions,
    raiseQuestion,
    listQuestion,
    unknownQuestion,
    decideQuestion,
    recordDecision,
    escalations,
    escalate,
    blockingQuestionsForStop,
  }
}
