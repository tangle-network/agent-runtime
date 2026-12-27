import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { type NativeRun, object } from './uncertain-create-protocol'

type Call = (run: NativeRun, name: string, args: object) => Promise<unknown>
type Note = (kind: string, values?: Record<string, unknown>) => void
const profile = (name: string, tools: string[] = []) => ({
  name,
  harness: 'codex',
  model: { provider: 'offline', default: 'fixture-model' },
  // An author owns children. The proofreader explicitly declines inherited coordination rights.
  tools: tools.length
    ? Object.fromEntries(tools.map((tool) => ['agent_runtime_coordination_' + tool, true]))
    : { agent_runtime_coordination_spawn_worker: false },
})

export function managedNativeTurns(directory: string, call: Call, note: Note) {
  const childMayFinish = Promise.withResolvers<void>()
  const secondMaySubmit = Promise.withResolvers<void>()
  const leadMayFinish = Promise.withResolvers<void>()
  const command = async (run: NativeRun, name: string, args: object) =>
    object(object(await call(run, name, args)).structuredContent)
  async function handIn(run: NativeRun, id: string) {
    const deadline = Date.now() + 45_000
    do {
      const observed = await command(run, 'observe_agent', { workerId: id, events: false })
      if (observed.status === 'done' && observed.outRef) {
        note('observed-hand-in', { workerId: id, continuity: observed.continuity })
        return observed.output
      }
      if (
        observed.error ||
        observed.status === 'failed' ||
        observed.status === 'down' ||
        observed.status === 'cancelled'
      )
        throw new Error('Could not observe hand-in: ' + JSON.stringify(observed))
      await delay(60)
    } while (Date.now() < deadline)
    throw new Error('No hand-in from ' + id)
  }
  return {
    secondMaySubmit,
    leadMayFinish,
    async act(
      run: NativeRun,
      name: string,
      ownerLoss: boolean,
      accountExhausted: boolean,
      returnBeforeLoss: boolean,
    ) {
      if (name === 'proofreader') {
        await childMayFinish.promise
        return
      }
      const workspace = join(directory, run.environmentId)
      const store = join(workspace, '.native')
      await mkdir(store, { recursive: true })
      const session = join(store, createHash('sha256').update(run.sessionId).digest('hex'))
      const pending = session + '.pending-submission'
      const submit = async (result: unknown) => {
        const receipt = await command(run, 'submit_result', { result })
        if (receipt.retained === 'this-result') {
          await rm(pending, { force: true })
        } else if (receipt.error === 'open-work') {
          // End this native turn so Runtime can deliver the queued child settlements at its wake.
          await writeFile(pending, JSON.stringify(result))
        } else throw new Error('Submission refused: ' + JSON.stringify(receipt))
      }
      if (existsSync(pending)) {
        await submit(JSON.parse(await readFile(pending, 'utf8')))
        return
      }
      if (name === 'root') {
        const author = await command(run, 'spawn_worker', {
          key: 'draft',
          task: 'Write a paragraph and hire a proofreader.',
          budget: { maxIterations: 12, maxTokens: 600, ...(!ownerLoss && { maxUsd: 0.0005 }) },
          profile: {
            ...profile('author', [
              'spawn_worker',
              'steer_agent',
              'observe_agent',
              'read_journal',
              'submit_result',
            ]),
            ...(accountExhausted && {
              seats: ['first-model', 'fixture-model'].map((model) => ({
                harness: 'codex',
                provider: 'offline',
                model,
                selector: { kind: 'all-eligible' },
              })),
            }),
          },
        })
        const id = String(author.workerId)
        const original = await handIn(run, id)
        note('lead-read-first', { workerId: id, result: original })
        if (ownerLoss) {
          if (returnBeforeLoss) {
            const next = await command(run, 'steer_agent', {
              workerId: id,
              instruction: 'The paragraph omits the page number. Append: Page 4.',
            })
            if (next.outcome !== 'continuation-admitted')
              throw new Error('Managed return was refused')
            note('lead-returned-draft', { workerId: next.workerId, priorWorkerId: id })
          }
          await leadMayFinish.promise
          // The same native lead can address its replacement coordinator only after its route is back.
          await command(run, 'read_journal', {})
          await submit({ delivered: original })
          return
        }
        const faults = [
          'The paragraph omits the page number. Append: Page 4.',
          'The paragraph omits its edition. Append: Third edition.',
          'The paragraph omits its revision date. Append: Revised in April.',
        ]
        const roundMs: number[] = []
        let current = id
        let revised = original
        for (const instruction of faults) {
          const sentAt = performance.now()
          const next = await command(run, 'steer_agent', { workerId: current, instruction })
          if (next.outcome !== 'continuation-admitted')
            throw new Error('Return refused: ' + JSON.stringify(next))
          note('lead-returned-draft', { workerId: next.workerId, priorWorkerId: current })
          current = String(next.workerId)
          if (accountExhausted) {
            const deadline = Date.now() + 35_000
            while (Date.now() < deadline) {
              const observed = await command(run, 'observe_agent', {
                workerId: current,
                events: false,
              })
              if (observed.status === 'failed') {
                note('lead-read-account-refusal', { workerId: current, failure: observed.failure })
                await submit({ delivered: original })
                return
              }
              if (observed.status === 'done' || observed.error)
                throw new Error('Expected account refusal: ' + JSON.stringify(observed))
              await delay(80)
            }
            throw new Error('The returned worker did not report its account refusal')
          }
          revised = await handIn(run, current)
          roundMs.push(Math.round(performance.now() - sentAt))
        }
        await submit({ delivered: revised, roundMs })
        return
      }
      if (name !== 'author') throw new Error('Unexpected native role ' + name)
      if (accountExhausted) {
        await submit({ text: 'A shelf guide.' })
        return
      }
      const file = join(workspace, 'paragraph.txt')
      const revision = run.reviewPrompt?.match(
        /Append: (Page 4\.|Third edition\.|Revised in April\.)/u,
      )?.[1]
      if (!revision) {
        const child = await command(run, 'spawn_worker', {
          key: 'proofread',
          task: 'Read the paragraph.',
          profile: profile('proofreader'),
          budget: { maxIterations: 2, maxTokens: 50, ...(!ownerLoss && { maxUsd: 0.0001 }) },
        })
        const childId = String(child.workerId)
        const early = await command(run, 'submit_result', { result: { paragraph: 'unfinished' } })
        if (early.accepted !== false) throw new Error('Submitted with a live proofreader')
        note('early-hand-in-refused', { childId })
        childMayFinish.resolve()
        await handIn(run, childId)
        const nonce = randomUUID()
        const text = 'A paragraph about ' + randomUUID()
        await writeFile(file, text, { flag: 'wx' })
        await writeFile(session, JSON.stringify({ nonce, childId }), { flag: 'wx' })
        const result = { text, commitment: createHash('sha256').update(nonce).digest('hex') }
        // The proofreader has finished; Runtime delivers that settlement when this native turn ends.
        await writeFile(pending, JSON.stringify(result), { flag: 'wx' })
        return
      }
      const prior = JSON.parse(await readFile(session, 'utf8'))
      const text = await readFile(file, 'utf8')
      const history = await command(run, 'read_journal', {})
      if (history.error)
        throw new Error('The returned author cannot read its new coordination scope')
      const denial = await command(run, 'steer_agent', {
        workerId: prior.childId,
        instruction: 'Review the old paragraph.',
      })
      note('returned-author-read', {
        environmentId: run.environmentId,
        childId: prior.childId,
        denial,
        toldChildrenEnded:
          run.reviewPrompt?.includes('All helpers from your previous round have ended.') === true,
      })
      await secondMaySubmit.promise
      const revised = text + ' ' + revision
      await writeFile(file, revised)
      const accepted = await command(run, 'submit_result', {
        result: { text: revised, remembered: prior.nonce },
      })
      if (accepted.retained !== 'this-result')
        throw new Error('The previous submission was accepted again')
    },
  }
}
