#!/usr/bin/env node
// Disposable Codex JSONL peer. Each exec is a new process. Only the native resume argument
// can select an earlier conversation, and only the working directory can supply the document.
const { createHash, randomUUID } = require('node:crypto')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.0.0-fixture\n')
  process.exit(0)
}
const sandbox = args[0] === 'sandbox-turn'
if (!sandbox && args[0] !== 'exec') throw new Error('unexpected fixture command')
const prompt = args.at(-1)
const thread = sandbox
  ? createHash('sha256').update(args[1]).digest('hex')
  : args[1] === 'resume'
    ? args[2]
    : randomUUID()
const transcript = join(sandbox ? '.sessions' : process.env.CODEX_HOME, thread + '.json')
const resumed = sandbox ? existsSync(transcript) : args[1] === 'resume'
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const remember = (file, value, flag) => writeFileSync(file, JSON.stringify(value), { flag })
// A fresh worker generates this value without the lead seeing or supplying it. Only the
// native session holds it between dispatches. The document and initial output store no secret.
const session = resumed ? read(transcript) : { secret: randomUUID(), messages: [] }
const history = session.messages
history.push(prompt)
remember(transcript, session, resumed ? 'w' : 'wx')

const fault = prompt.match(/repair-[0-9a-f-]{36}/)?.[0]
if (resumed !== Boolean(fault)) throw new Error('repair requires a resumed conversation')
const reference = history[0].match(/brief-[0-9a-f-]{36}/)?.[0]
if (!reference) throw new Error('Missing initial brief')
const document = sandbox ? 'draft.json' : reference + '.json'
const draft = resumed ? read(document) : { documentId: randomUUID(), fixes: [] }
if (fault) draft.fixes.push(fault)
remember(document, draft, resumed ? 'w' : 'wx')
const output = {
  ...draft,
  ...(sandbox ? {} : { nativeThreadId: thread }),
  recalled: reference,
  commitment: createHash('sha256').update(session.secret).digest('hex'),
  ...(resumed ? { remembered: session.secret } : {}),
  previous: history.slice(1, -1).map((turn) => turn.match(/repair-[0-9a-f-]{36}/)?.[0]),
}
if (sandbox) {
  process.stdout.write(JSON.stringify(output))
} else {
  const event = (value) => process.stdout.write(JSON.stringify(value) + '\n')
  event({ type: 'thread.started', thread_id: thread })
  event({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(output) } })
  event({ type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 2 } })
}
