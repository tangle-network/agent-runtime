/**
 * What `@tangle-network/agent-runtime/durable` costs a host at load. A Cloudflare Worker must finish
 * its global scope within one second, and everything its bundle keeps runs there. The first case
 * bundles a chat route with wrangler, from outside this package, and answers a turn in workerd. The
 * second loads the entry in Node, which drops nothing, so the entry itself must reach neither
 * agent-eval's root nor its campaign code. Reads the `dist/` that `pnpm build` wrote.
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
  const packages = join(host, 'node_modules', '@tangle-network')
  mkdirSync(packages, { recursive: true })
  symlinkSync(resolve('.'), join(packages, 'agent-runtime'), 'dir')
  const evaluation = resolve('node_modules/@tangle-network/agent-eval')
  symlinkSync(evaluation, join(packages, 'agent-eval'), 'dir')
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

it('leaves the agent-eval root and its campaign code unloaded in Node', async () => {
  const host = await consumer('durable-load')
  writeFileSync(
    join(host, 'load.mjs'),
    `import { registerHooks } from 'node:module'
const loaded = new Set()
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context)
    loaded.add(resolved.url)
    return resolved
  },
})
await import('@tangle-network/agent-runtime/durable')
const durable = [...loaded]
await import('@tangle-network/agent-eval/campaign')
process.stdout.write(JSON.stringify({ durable, later: [...loaded].slice(durable.length) }))`,
  )
  const child = spawnSync(process.execPath, ['load.mjs'], {
    cwd: host,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  expect(child.status, child.stderr).toBe(0)
  const { durable, later } = JSON.parse(child.stdout) as Record<'durable' | 'later', string[]>
  expect(durable.some((url) => url.endsWith('/dist/durable.js'))).toBe(true)
  expect(durable.filter((url) => url.endsWith('/agent-eval/dist/index.js'))).toEqual([])
  const deferred = later.filter((url) => url.includes('/agent-eval/dist/'))
  expect(deferred.some((url) => url.endsWith('/dist/campaign/index.js'))).toBe(true)
  // The entry alone would be a file of re-exports: its own code has to stay unloaded too.
  expect(deferred.length).toBeGreaterThan(1)
}, 60_000)
