import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { perWorker, sleepingComputers, workerProfile } from './sleeping-computers'

/**
 * A manager process with one worker. It dies once the journal says that the worker finished: while
 * its computer still runs (`running`), once it sleeps (`asleep`), or after the worker was called
 * back and as its computer is asked to start (`called-back`), or as the turn is sent to a computer
 * that was rebuilt (`rebuilt`). `resume` is the next process.
 */
const [directory, phase] = process.argv.slice(2) as [
  string,
  'running' | 'asleep' | 'called-back' | 'rebuilt' | 'resume',
]
const { service, context, makeWorkerAgent, run } = sleepingComputers(directory)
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

const ended: string[] = []
const result = await run(
  async (scope) => {
    if (phase === 'resume') {
      for (let next = await scope.next(); next !== null; next = await scope.next())
        ended.push(`${next.handle.id} ${next.kind}`)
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
    const started = (await call('spawn_worker', { profile, task: 'Write it.' })) as {
      workerId: string
    }
    await scope.next()
    if (phase === 'running') return die()
    while (Object.values(service.computers()).some(({ state }) => state === 'running'))
      await new Promise((resolve) => setTimeout(resolve, 2))
    if (phase === 'asleep') return die()
    await call('steer_agent', { workerId: started.workerId, instruction: 'Shorten it.' })
    return await scope.next()
  },
  phase === 'resume' ? { resume: true } : {},
)
process.stdout.write(`${JSON.stringify({ kind: result.kind, ended })}\n`)
