import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'
import { contentAddress } from '../../src/durable/content-address'
import { FileResultBlobStore } from '../../src/durable/spawn-journal/result-blob-store'
import { isStoredList } from '../../src/durable/stored-list'
import { readRootStream } from '../../src/runtime/supervise/root-stream'

const run = promisify(execFile)

const supervisor = (directory: string, ...args: string[]) =>
  run(
    process.execPath,
    ['--import', 'tsx', 'tests/helpers/picture-turn-child.ts', directory, ...args],
    { maxBuffer: 1 << 24 },
  )

const tool = (id: string, state: object) => ({
  type: 'message.part.updated',
  data: { part: { id, type: 'tool', tool: 'read', callID: id, state } },
})
const claudePicture = (data: string) => [
  { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
]

// A crash in the middle of a turn, then a second supervisor process that is sent the turn from its
// start: what a move to another computer does to a lead that has been looking at pictures.
it('keeps each picture of a turn once, whole, and saves no result twice after a restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'turn-pictures-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const [first, second] = [randomBytes(200_000), randomBytes(150_000)].map((bytes) =>
    bytes.toString('base64'),
  ) as [string, string]
  const address = `data:image/png;base64,${second}`
  const written = 'A'.repeat(20_000)
  const input = { file_path: 'a.png' }
  const turn = [
    tool('call-1', { status: 'running', input }),
    tool('call-1', { status: 'completed', input, output: claudePicture(first) }),
    tool('call-2', { status: 'running', input }),
    tool('call-2', { status: 'completed', input, output: claudePicture(first) }),
    tool('call-3', { status: 'running', input }),
    tool('call-3', { status: 'completed', input, output: [{ image_url: address }] }),
    tool('call-4', { status: 'running', input }),
    tool('call-4', { status: 'completed', input, output: `${written} and prose` }),
    { type: 'message.part.updated', data: { part: { id: 'text', type: 'text', text: written } } },
  ]
  const recording = join(directory, 'turn.jsonl')
  await writeFile(
    recording,
    turn.map((event, index) => `${JSON.stringify({ id: `${index}`, ...event })}\n`).join(''),
  )
  await expect(supervisor(directory, 'kill', recording, '6')).rejects.toMatchObject({
    signal: 'SIGKILL',
  })
  const { stdout } = await supervisor(directory, 'finish', recording)
  expect(JSON.parse(stdout.trim().split('\n').at(-1)!), stdout).toMatchObject({ kind: 'winner' })

  const runDir = join(directory, 'run')
  const events = (await readRootStream(runDir))!.flatMap((row) =>
    'event' in row ? [row.event] : [],
  )
  // Each call and each result is in the file once, though both processes were sent the first six.
  for (const kind of ['tool_call', 'tool_result'] as const)
    expect(events.flatMap((event) => (event.kind === kind ? [event.toolCallId] : []))).toEqual([
      'call-1',
      'call-2',
      'call-3',
      'call-4',
    ])
  const results = events.flatMap((event) => (event.kind === 'tool_result' ? [event.result] : []))
  const named = JSON.stringify(results.slice(0, 3)).match(/runtime-blob:sha256:[0-9a-f]{64}/g)!
  expect(named).toHaveLength(3)
  expect(named[1]).toBe(named[0])
  const blobs = new FileResultBlobStore(join(runDir, 'blobs'))
  const pictures = named.map((name) => blobs.get(name.slice('runtime-blob:'.length)))
  expect(await Promise.all(pictures)).toEqual([first, first, address])
  // Prose stays where it is, and so does an answer that only looks like a picture.
  expect(JSON.stringify(results[3])).toContain(`${written} and prose`)
  expect(events).toContainEqual(expect.objectContaining({ kind: 'text_delta', text: written }))

  const files = await readdir(runDir, { recursive: true, withFileTypes: true })
  const holding = []
  for (const file of files.filter((entry) => entry.isFile())) {
    const text = await readFile(join(file.parentPath, file.name), 'utf8')
    if (text.includes(first)) holding.push(file.name)
  }
  expect(holding).toHaveLength(1)
}, 120_000)

// The events of a long turn are read from a file, so a turn stopped halfway and finished by another
// process has to settle on the record an undisturbed one settles on, byte for byte.
it('settles a long turn on the same events and digest after a restart', async () => {
  const turn = Array.from({ length: 1_500 }, (_, index) => {
    const id = `call-${index}`
    const input = { command: `step ${index} \u2603`, 2: 'second', 1: 'first' }
    const output = `${index} "quoted" \ud83d\ude80\n`.repeat(60)
    return index % 3 === 0
      ? tool(id, { status: 'completed', input, output })
      : { type: 'message.part.updated', data: { part: { id, type: 'text', text: output } } }
  }).map((event, index) => ({ id: `${index + 1}`, ...event }))
  const settled = async (...restart: string[]) => {
    const directory = await mkdtemp(join(tmpdir(), 'turn-restart-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const recording = join(directory, 'turn.jsonl')
    await writeFile(recording, turn.map((event) => `${JSON.stringify(event)}\n`).join(''))
    if (restart.length > 0)
      await expect(supervisor(directory, 'kill', recording, ...restart)).rejects.toMatchObject({
        signal: 'SIGKILL',
      })
    const { stdout } = await supervisor(directory, 'finish', recording)
    expect(JSON.parse(stdout.trim().split('\n').at(-1)!), stdout).toMatchObject({ kind: 'winner' })
    const journal = await readFile(join(directory, 'run', 'spawn-journal.jsonl'), 'utf8')
    const outRef = /"kind":"execution-result".*?"outRef":"(sha256:[0-9a-f]{64})"/.exec(journal)![1]!
    const blobs = join(directory, 'run', 'blobs')
    const text = await readFile(join(blobs, `${outRef.replace(':', '-')}.json`), 'utf8')
    return { outRef, text, stored: await new FileResultBlobStore(blobs).get(outRef) }
  }
  const [whole, restarted] = await Promise.all([settled(), settled('700')])
  expect(restarted.outRef).toBe(whole.outRef)
  expect(restarted.text).toBe(whole.text)
  const { events } = restarted.stored as { events: Array<{ id: string }> }
  expect(isStoredList(events)).toBe(true)
  expect(events.slice(0, turn.length)).toEqual(turn.map((event) => expect.objectContaining(event)))
  // Read whole into memory, the file is the value its address names, as every other reader sees it.
  expect(contentAddress(JSON.parse(restarted.text))).toBe(restarted.outRef)
}, 120_000)
