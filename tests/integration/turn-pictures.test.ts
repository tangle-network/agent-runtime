import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'
import { FileResultBlobStore } from '../../src/durable/spawn-journal/result-blob-store'
import { readRootStream } from '../../src/runtime/supervise/root-stream'

const run = promisify(execFile)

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
  const supervisor = (...args: string[]) =>
    run(
      process.execPath,
      ['--import', 'tsx', 'tests/helpers/picture-turn-child.ts', directory, ...args],
      { maxBuffer: 1 << 24 },
    )
  await expect(supervisor('kill', recording, '6')).rejects.toMatchObject({ signal: 'SIGKILL' })
  const { stdout } = await supervisor('finish', recording)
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
