import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import { superviseProvisionedWorker } from './partial-provision-peer'

// One supervisor process over a run directory and the Sandbox at `url`. It dies as a real process
// does on either side of the record that retires the worker's spent create key: `unrecorded` once
// the provider confirmed the box is gone, `recorded` once that record is durable.
const [url, runDir, dies, attempts, causes] = process.argv.slice(2)
if (!url || !runDir || !dies || !attempts) throw new Error('expected a peer, a run and its bounds')
const append = FileSpawnJournal.prototype.appendEvent
FileSpawnJournal.prototype.appendEvent = async function (root, event) {
  const retires = event.kind === 'execution-abandoned'
  if (retires && dies === 'unrecorded') process.kill(process.pid, 'SIGKILL')
  await append.call(this, root, event)
  if (retires && dies === 'recorded') process.kill(process.pid, 'SIGKILL')
  // A box whose delete failed is never retired, so its process dies on the first failed attempt.
  if (event.kind === 'driver-attempt' && dies === 'attempted') process.kill(process.pid, 'SIGKILL')
}
await superviseProvisionedWorker({
  url,
  runDir,
  maxAttempts: Number(attempts),
  ...(causes === undefined ? {} : { maxCauseFailures: Number(causes) }),
})
