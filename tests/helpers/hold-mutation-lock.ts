import { type ChildProcess, spawn } from 'node:child_process'

/**
 * Another process takes the run's mutation lock, reports it, and holds it until `release()`: a
 * slow disk. `release()` resolves to the holder's clock just before it let go, so a write that
 * completes at or after that reading waited for the lock. The holder used to let go on a timer and
 * the test compared elapsed time with a fixed 2.5 s, which a loaded gate host broke (11-20).
 */
export function holdMutationLock(lockFile: string, children: Set<ChildProcess>) {
  const source = `
    import { tryAcquireAtomicFileLock } from '@tangle-network/agent-eval/ledger-core'
    const taken = tryAcquireAtomicFileLock({ lockPath: ${JSON.stringify(`${lockFile}.mutation`)} })
    if (!taken.acquired) { console.log('refused'); process.exit(1) }
    console.log('held')
    process.stdin.once('data', () => {
      const at = Date.now()
      taken.lock.release()
      console.log('released ' + at)
    })
  `
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  children.add(child)
  let output = ''
  const waits = new Set<() => void>()
  child.stdout!.on('data', (chunk) => {
    output += String(chunk)
    for (const check of waits) check()
  })
  const line = (pattern: RegExp) =>
    new Promise<RegExpMatchArray>((resolve, reject) => {
      const done = () => {
        waits.delete(check)
        child.off('exit', exited)
      }
      const check = () => {
        const match = output.match(pattern)
        if (match) {
          done()
          resolve(match)
        } else if (output.includes('refused')) {
          done()
          reject(new Error('the holder could not take the lock'))
        }
      }
      const exited = (code: number | null) => {
        done()
        reject(new Error(`holder exited ${code} before ${pattern}`))
      }
      waits.add(check)
      child.once('exit', exited)
      check()
    })
  return line(/held/).then(() => ({
    child,
    /** Lets go of the lock; resolves to the holder's `Date.now()` just before it did. */
    release: async () => {
      const released = line(/released (\d+)/)
      child.stdin!.write('release\n')
      return Number((await released)[1])
    },
  }))
}
