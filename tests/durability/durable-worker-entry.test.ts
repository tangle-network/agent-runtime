/**
 * What `@tangle-network/agent-runtime/durable` costs a host at load. A Cloudflare Worker must finish
 * its global scope within one second, and everything its bundle keeps runs there. The first case
 * bundles a chat route with wrangler, from outside this package, and answers a turn in workerd. The
 * second loads the entry in Node, which has no bundler to drop anything. Reads the `dist/` that
 * `pnpm build` wrote.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Miniflare } from 'miniflare'
import { expect, it, onTestFinished } from 'vitest'

const compatibility = {
  compatibility_date: '2026-07-28',
  compatibility_flags: ['nodejs_compat'],
}

async function consumer(name: string) {
  const host = await mkdtemp(join(tmpdir(), `${name}-`))
  onTestFinished(() => rm(host, { recursive: true, force: true }))
  mkdirSync(join(host, 'node_modules', '@tangle-network'), { recursive: true })
  symlinkSync(resolve('.'), join(host, 'node_modules', '@tangle-network', 'agent-runtime'), 'dir')
  return host
}

const worker = `
import { deriveExecutionId, handleChatTurn } from '@tangle-network/agent-runtime/durable'

export default {
  async fetch() {
    const identity = { tenantId: 'tenant', sessionId: 'session', userId: 'user', turnIndex: 0 }
    let saved
    const { body, contentType } = handleChatTurn({
      identity,
      hooks: {
        produce: () => ({
          stream: (async function* () {
            yield { type: 'message.part.updated', data: { text: 'hello' } }
          })(),
          finalText: () => 'hello',
        }),
        persistAssistantMessage: async (turn) => {
          saved = turn.finalText
        },
      },
    })
    const lines = (await new Response(body).text()).trim().split('\\n').map((line) => JSON.parse(line))
    const executionId = deriveExecutionId({ ...identity, projectId: 'project' })
    return Response.json({ contentType, types: lines.map((line) => line.type), saved, executionId })
  },
}
`

it('answers a chat turn in a Worker whose bundle holds no agent-eval', async () => {
  const host = await consumer('durable-worker')
  writeFileSync(join(host, 'worker.js'), worker)
  writeFileSync(
    join(host, 'wrangler.json'),
    JSON.stringify({ name: 'durable-worker-check', main: 'worker.js', ...compatibility }),
  )
  const out = join(host, 'out')
  const metafile = join(host, 'meta.json')
  const bundled = spawnSync(
    process.execPath,
    [
      resolve('node_modules/wrangler/bin/wrangler.js'),
      ...['deploy', '--dry-run', '--outdir', out, '--metafile', metafile],
    ],
    { cwd: host, encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } },
  )
  expect(bundled.status, `${bundled.stdout}\n${bundled.stderr}`).toBe(0)

  const meta = JSON.parse(readFileSync(metafile, 'utf8')) as {
    outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }> }>
  }
  const kept = Object.values(meta.outputs)
    .flatMap((output) => Object.entries(output.inputs))
    .filter(([, input]) => input.bytesInOutput > 0)
    .map(([file]) => file)
  expect(kept.some((file) => file.includes('/dist/'))).toBe(true)
  const unused = /node_modules\/.*agent-(eval|interface|core)/
  expect(kept.filter((file) => unused.test(file))).toEqual([])

  const script = readdirSync(out).find((file) => file.endsWith('.js'))
  const miniflare = new Miniflare({
    compatibilityDate: compatibility.compatibility_date,
    compatibilityFlags: compatibility.compatibility_flags,
    modules: true,
    modulesRoot: out,
    scriptPath: join(out, script!),
  })
  onTestFinished(() => miniflare.dispose())
  const response = await miniflare.dispatchFetch('http://worker.test')
  expect(await response.json()).toMatchObject({
    contentType: 'application/x-ndjson',
    types: ['session.run.started', 'message.part.updated', 'session.run.completed'],
    saved: 'hello',
    executionId: 'project:session:0',
  })
}, 120_000)

it('loads durable in Node without the campaign code only a version chain runs', async () => {
  const host = await consumer('durable-load')
  writeFileSync(
    join(host, 'load.mjs'),
    `import { registerHooks } from 'node:module'
const loaded = []
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context)
    loaded.push(resolved.url)
    return resolved
  },
})
await import('@tangle-network/agent-runtime/durable')
process.stdout.write(JSON.stringify(loaded))`,
  )
  const child = spawnSync(process.execPath, ['load.mjs'], {
    cwd: host,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  expect(child.status, child.stderr).toBe(0)
  const loaded = JSON.parse(child.stdout) as string[]
  expect(loaded.some((url) => url.endsWith('/dist/durable.js'))).toBe(true)
  expect(loaded.filter((url) => url.endsWith('/agent-eval/dist/campaign/index.js'))).toEqual([])
}, 60_000)
