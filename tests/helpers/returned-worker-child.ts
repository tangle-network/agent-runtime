import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { noMoney, perWorker, sleepingComputers, workerProfile } from './sleeping-computers'

/**
 * A manager process with one worker. It dies once the journal says that the worker finished: while
 * its computer still runs (`running`), once it sleeps (`asleep`), or after the worker was called
 * back and as its computer is asked to start (`called-back`), or as the turn is sent to a computer
 * that was rebuilt (`rebuilt`) or whose stop was confirmed after the call (`sent`), or after its
 * start was refused for money (`refused`), or when neither start nor delete worked (`stuck`). With
 * `more-budget` the worker had ended over its budget, and a larger one went on in its computer,
 * which never stopped.
 * `resume` is the next process, in which the computer can have other files, or still no money.
 */
const [directory, phase] = process.argv.slice(2) as [
  string,
  (
    | 'running'
    | 'asleep'
    | 'called-back'
    | 'rebuilt'
    | 'sent'
    | 'refused'
    | 'stuck'
    | 'more-budget'
    | 'resume'
    | 'resume-other-files'
    | 'resume-no-money'
  ),
]
const resumes = phase.startsWith('resume')
const { service, context, makeWorkerAgent, run } = sleepingComputers(directory, 1)
const die = (): never => {
  process.kill(process.pid, 'SIGKILL')
  throw new Error('unreachable')
}
const never = new Promise<never>(() => {})
if (phase === 'running') service.beforeSleep = () => never
if (phase === 'called-back') service.beforeWake = die
if (phase === 'rebuilt') {
  service.comesBack = () => 'backup'
  service.beforeTurn = () => service.wanted.length > 0 && die()
}

const called = Promise.withResolvers<void>()
if (phase === 'sent') {
  service.beforeSleep = () => called.promise
  service.beforeTurn = () => service.wanted.length > 0 && die()
}
if (phase === 'refused')
  service.beforeWake = () => {
    if (service.wanted.length > 1) return die()
    throw noMoney()
  }
if (phase === 'stuck') {
  service.beforeWake = () => {
    throw new Error('502: Bad gateway')
  }
  service.beforeDestroy = service.beforeWake
}
if (phase === 'more-budget') service.beforeTurn = () => service.turns().length > 1 && die()
if (phase === 'resume-other-files') service.comesBack = () => 'empty disk'
if (phase === 'resume-no-money') {
  service.aheadMs = 2 * 24 * 3_600_000
  service.beforeWake = () => {
    throw noMoney()
  }
}

const ended: string[] = []
const result = await run(
  async (scope) => {
    if (resumes) {
      for (let next = await scope.next(); next !== null; next = await scope.next())
        ended.push(
          next.kind === 'done'
            ? `${next.handle.id} done`
            : `${next.handle.id} down ${next.retainedExecution ?? 'for good'}: ${next.reason}`,
        )
      return 'finished'
    }
    const { tools } = createCoordinationTools({
      scope,
      blobs: context.blobs,
      makeWorkerAgent,
      perWorker,
    })
    const call = (name: string, args: object) =>
      tools.find((tool) => tool.name === name)!.handler(args)
    const profile = workerProfile('writer')
    if (phase === 'more-budget') {
      const work = { profile, task: 'Write it.', key: 'writer' }
      // One turn uses 5 tokens.
      await call('spawn_worker', { ...work, budget: { maxTokens: 1 } })
      await scope.next()
      await call('spawn_worker', { ...work, budget: { maxTokens: 50 } })
      return await scope.next()
    }
    const started = (await call('spawn_worker', { profile, task: 'Write it.' })) as {
      workerId: string
    }
    await scope.next()
    if (phase === 'running') return die()
    const asleep = async () => {
      while (Object.values(service.computers()).some(({ state }) => state === 'running'))
        await new Promise((resolve) => setTimeout(resolve, 2))
    }
    if (phase !== 'sent') await asleep()
    if (phase === 'asleep') return die()
    await call('steer_agent', { workerId: started.workerId, instruction: 'Shorten it.' })
    // The stop is confirmed only once the journal has the later worker, without any files.
    for (let spawned = false; !spawned; )
      spawned = ((await context.journal.loadTree('root')) ?? []).some(
        (event) => event.kind === 'spawned' && event.continues !== undefined,
      )
    called.resolve()
    const next = await scope.next()
    return phase === 'stuck' ? die() : next
  },
  resumes ? { resume: true } : {},
)
process.stdout.write(`${JSON.stringify({ kind: result.kind, ended, asked: service.asked })}\n`)
