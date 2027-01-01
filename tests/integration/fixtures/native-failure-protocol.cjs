#!/usr/bin/env node
// Disposable native stdout/exit protocol, never a model client. Bridge owns all HTTP handling.
const fs = require('node:fs')
if (process.argv.includes('--version')) {
  process.stdout.write('native-protocol-fixture 1\n')
  process.exit(0)
}
// Bridge starts Claude in one of two ways: one process per answer, or one process that stays open and reads each turn
// from stdin (`--replay-user-messages`). The stand-in speaks both.
const retained = process.argv.includes('--replay-user-messages')
const named = process.argv.indexOf('--session-id')
const session = named === -1 ? 'failure-projection-fixture' : process.argv[named + 1]
const scenario = JSON.parse(fs.readFileSync('native-case.json', 'utf8'))
fs.writeFileSync('native.pid', String(process.pid))
if (scenario.kind === 'capture') {
  fs.appendFileSync('native-capture-launches.jsonl', `${JSON.stringify({ pid: process.pid })}\n`)
  fs.writeFileSync(
    'native-transcript.jsonl',
    `${JSON.stringify({
      nativeSessionId: session,
      text: 'actual-native-file-canary',
    })}\n`,
  )
}
const event = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
event({
  type: 'system',
  subtype: 'init',
  session_id: session,
  model: 'protocol-fixture-model',
})
const exitCode = scenario.kind === 'model' ? 7 : scenario.kind === 'auth' ? 9 : 0
const answer = (message) => {
  if (scenario.kind === 'abort') {
    setInterval(() => {}, 100)
  } else {
    // An open process that has answered is done with the turn, so one that fails ends before its answer.
    if (scenario.kind !== 'auth' && !(retained && exitCode !== 0)) {
      const result =
        scenario.result ??
        JSON.stringify({
          delivered: true,
          failure: {
            code: 'credential-refused',
            owner: 'caller',
            cause: 'worker-authored, never authority',
            providerCode: 'subscription_required',
            remediation: {
              cause: 'not_authenticated',
              fix: 'x'.repeat(257),
              harness: 'claude-code',
              provider: 'anthropic',
            },
          },
        })
      // A process that stays open sends its text as deltas too, and Bridge reads the text from them.
      if (retained)
        event({
          type: 'stream_event',
          session_id: session,
          parent_tool_use_id: null,
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: result },
          },
        })
      event({
        type: 'assistant',
        message: {
          id: 'answer',
          ...(scenario.model ? { model: scenario.model } : {}),
          ...(retained ? { usage: { input_tokens: 0, output_tokens: 0 } } : {}),
          content: [{ type: 'text', text: result }],
        },
      })
      event({
        type: 'result',
        subtype: 'success',
        session_id: session,
        result,
        is_error: false,
        usage: { input_tokens: 0, output_tokens: 0 },
        total_cost_usd: 0,
      })
    }
    if (message && exitCode === 0)
      event({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
    if (retained && exitCode === 0) return
    setTimeout(() => {
      if (scenario.kind === 'model') process.stderr.write('unknown model: protocol-fixture-model\n')
      if (scenario.kind === 'auth')
        process.stderr.write('authentication required: login required\n')
      fs.writeFileSync('native-exit.json', JSON.stringify({ pid: process.pid, exitCode }))
      // An open stdin keeps the process alive, so a failure has to end it itself.
      process.exit(exitCode)
    }, 45)
  }
}
if (!retained) answer()
else {
  const input = require('node:readline').createInterface({ input: process.stdin })
  input.on('line', (line) => {
    const message = JSON.parse(line)
    if (message.type !== 'user') return
    for (const state of ['queued', 'started'])
      event({ type: 'command_lifecycle', command_uuid: message.uuid, state })
    event({
      type: 'user',
      uuid: message.uuid,
      session_id: session,
      parent_tool_use_id: null,
      message: message.message,
    })
    answer(message)
  })
  input.on('close', () => {
    fs.writeFileSync('native-exit.json', JSON.stringify({ pid: process.pid, exitCode: 0 }))
    process.exit(0)
  })
}
