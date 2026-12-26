import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)

// Real archives cut to what admission reads, package.json and every .d.ts, byte for byte:
// sandbox-ui 11.0.5 from registry.npmjs.org (sha512-CTClMLUR...HuJNQ==), sandbox-ui 11.0.6 as
// "Auto Release & Publish" run 46210881428 packed it from 5f9263c8, and charts 4.0.29 from npm.
const fixtures = join(process.cwd(), 'tests', 'fixtures', 'release-admission')
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

/** A registry that `npm view` and `npm pack` read over HTTP, serving exact archive bytes. */
async function startRegistry() {
  const packages = new Map<string, Map<string, Buffer>>()
  const publishTimes = new Map<string, Record<string, string>>()
  let url = ''
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://registry')
    const path = decodeURIComponent(pathname.slice(1))
    const download = /^(.+)\/-\/.+-(\d+\.\d+\.\d+)\.tgz$/.exec(path)
    if (download) {
      const bytes = packages.get(download[1])?.get(download[2])
      response.writeHead(bytes ? 200 : 404).end(bytes)
      return
    }
    response.setHeader('content-type', 'application/json')
    const versions = packages.get(path)
    if (!versions) {
      response.writeHead(404).end(JSON.stringify({ error: 'Not found' }))
      return
    }
    const manifests = [...versions].map(([version, bytes]) => {
      const dist = {
        tarball: `${url}/${path}/-/${path.split('/').at(-1)}-${version}.tgz`,
        shasum: createHash('sha1').update(bytes).digest('hex'),
        integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      }
      return [version, { name: path, version, dist }] as const
    })
    const latest = manifests.at(-1)?.[0]
    const body = {
      name: path,
      'dist-tags': { latest },
      versions: Object.fromEntries(manifests),
      time: publishTimes.get(path),
    }
    response.writeHead(200).end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture registry did not listen')
  url = `http://127.0.0.1:${address.port}`
  return {
    url,
    publish(name: string, version: string, bytes: Buffer, publishedAt = '2026-01-01T00:00:00Z') {
      publishTimes.set(name, { ...publishTimes.get(name), [version]: publishedAt })
      packages.set(name, new Map([...(packages.get(name) ?? []), [version, bytes]]))
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

async function setup() {
  const work = await mkdtemp(join(tmpdir(), 'release-admission-heritage-'))
  const registry = await startRegistry()
  cleanups.push(async () => {
    await registry.close()
    await rm(work, { recursive: true, force: true })
  })
  const userconfig = join(work, 'user.npmrc')
  const globalconfig = join(work, 'global.npmrc')
  await Promise.all([writeFile(userconfig, ''), writeFile(globalconfig, '')])
  // Only this registry answers: no inherited npm configuration, user file or shared cache.
  const inherited = Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key))
  const env = {
    ...Object.fromEntries(inherited),
    npm_config_registry: registry.url,
    npm_config_cache: join(work, 'npm-cache'),
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig,
    npm_config_update_notifier: 'false',
  }
  return { work, registry, env }
}

/** Run the admission entry point the admit-release action runs, on one archive. */
async function admit(env: NodeJS.ProcessEnv, archive: string, ...flags: string[]) {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ['scripts/check-version-bump.mjs', '--archive', archive, ...flags],
      { cwd: process.cwd(), env },
    )
    return { admitted: true, output: stdout }
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string }
    return { admitted: false, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` }
  }
}

type Manifest = { version: string } & Record<string, unknown>

async function pack(work: string, manifest: Manifest, declarations: string) {
  const root = await mkdtemp(join(work, 'archive-'))
  await mkdir(join(root, 'package', 'dist'), { recursive: true })
  await writeFile(join(root, 'package', 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(join(root, 'package', 'dist', 'index.d.ts'), declarations)
  const archive = join(root, `${manifest.version}.tgz`)
  await execFileAsync('tar', ['-czf', archive, '-C', root, 'package'])
  return archive
}

describe('release admission reads own members beside a heritage clause over a dependency', () => {
  it('admits sandbox-ui 5f9263c8 as a patch over 11.0.5', { timeout: 120_000 }, async () => {
    const { registry, env } = await setup()
    const read = (name: string) => readFile(join(fixtures, `${name}-types.tar.gz`))
    registry.publish('@tangle-network/sandbox-ui', '11.0.5', await read('sandbox-ui-11.0.5'))
    registry.publish('@tangle-network/charts', '4.0.29', await read('charts-4.0.29'))
    const candidate = join(fixtures, 'sandbox-ui-11.0.6-5f9263c8-types.tar.gz')

    const patch = await admit(env, candidate)
    expect(patch.output).toContain('@tangle-network/sandbox-ui@11.0.6 admitted over 11.0.5')
    expect(patch.admitted).toBe(true)

    // A major has to name a break, and TraceWorkspaceProps gaining `conversationContext?` is none.
    const major = await admit(env, candidate, '--as', '12.0.0')
    expect(major.output).toContain('names no incompatibility; publish 11.0.6')
    expect(major.admitted).toBe(false)
  })

  // The form of sandbox-ui's TraceWorkspaceProps: Omit over a local alias of a dependency's props.
  const waterfall = (live = '  live?: boolean;\n') => {
    const members = `  trace: string;\n${live}  label?: string | number;\n`
    return `export interface WaterfallProps {\n${members}}\n`
  }
  const files = '  files?: string;\n'
  type Edit = { own?: string; clause?: string; base?: string }
  const workspace = (edit: Edit = {}) => {
    const own = edit.own ?? files
    const clause = edit.clause ?? 'Omit<Base, "trace">'
    const base = edit.base ?? 'WaterfallProps'
    const imported = 'import { WaterfallProps } from "@fixture/waterfall";\n'
    const props = `export interface WorkspaceProps extends ${clause} {\n  trace: number;\n${own}}\n`
    return `${imported}type Base = ${base};\n${props}`
  }
  const manifest = (version: string, waterfallRange = '^1.0.0') => ({
    name: '@fixture/workspace',
    version,
    type: 'module',
    exports: { '.': { types: './dist/index.d.ts' } },
    peerDependencies: { '@fixture/waterfall': waterfallRange },
  })

  async function released(
    options: { waterfallRange?: string; servesWaterfall?: boolean; laterPublishedAt?: string } = {},
  ) {
    const { waterfallRange = '^1.0.0', servesWaterfall = true } = options
    const fixture = await setup()
    const publish = async (name: string, version: string, archive: Promise<string>, at?: string) =>
      fixture.registry.publish(name, version, await readFile(await archive), at)
    const exports = { '.': { types: './dist/index.d.ts' } }
    const dependency = (version: string, members?: string) =>
      pack(fixture.work, { name: '@fixture/waterfall', version, exports }, waterfall(members))
    if (servesWaterfall) {
      await publish('@fixture/waterfall', '1.0.0', dependency('1.0.0'))
      // A later patch of the dependency whose props lost `live`.
      await publish(
        '@fixture/waterfall',
        '1.0.1',
        dependency('1.0.1', ''),
        options.laterPublishedAt,
      )
    }
    const previous = pack(fixture.work, manifest('1.0.0', waterfallRange), workspace())
    await publish('@fixture/workspace', '1.0.0', previous)
    return fixture
  }

  it('admits an own optional member added beside Omit over a dependency as a patch', async () => {
    const { work, env } = await released()
    const own = `${files}  context?: string;\n`
    const candidate = await pack(work, manifest('1.0.1'), workspace({ own }))
    const result = await admit(env, candidate)
    expect(result.output).toContain('@fixture/workspace@1.0.1 admitted over 1.0.0')
    expect(result.admitted).toBe(true)
  })

  it.each([
    ['a removed own member', { own: '' }],
    ['a changed base under the same clause text', { base: 'Omit<WaterfallProps, "live">' }],
    ['an own member that narrows an inherited one', { own: `${files}  label?: string;\n` }],
  ])('still refuses %s as breaking', async (_change, edit) => {
    const { work, env } = await released()
    const candidate = await pack(work, manifest('1.0.1'), workspace(edit))
    const result = await admit(env, candidate)
    expect(result.output).toContain('@fixture/workspace@1.0.1 needs a major bump over 1.0.0')
    expect(result.output).toContain('WorkspaceProps')
    expect(result.admitted).toBe(false)
  })

  it('still refuses an own member added while the dependency base changed shape', async () => {
    const { work, env } = await released({ waterfallRange: '1.0.0' })
    const own = `${files}  context?: string;\n`
    const candidate = await pack(work, manifest('1.0.1', '1.0.1'), workspace({ own }))
    const result = await admit(env, candidate)
    expect(result.output).toContain('@fixture/workspace@1.0.1 needs a major bump over 1.0.0')
    expect(result.admitted).toBe(false)
  })

  it('compares archive declarations using the peers published by the release cohort cutoff', async () => {
    const { registryCutoff } = JSON.parse(await readFile('release/cohort.json', 'utf8'))
    const laterPublishedAt = new Date(Date.parse(registryCutoff) + 1_000).toISOString()
    const { work, env } = await released({ waterfallRange: '1.0.0', laterPublishedAt })
    const candidate = await pack(
      work,
      manifest('1.0.1'),
      workspace({ own: `${files}  context?: string;\n` }),
    )

    const current = await admit(env, candidate)
    expect(current.output).toContain('needs a major bump over 1.0.0')
    const frozen = await admit(env, candidate, '--cohort-dependencies')
    expect(frozen.output).toContain('@fixture/workspace@1.0.1 admitted over 1.0.0')
  })

  it('still refuses an own member added beside a dependency it cannot read', async () => {
    const { work, env } = await released({ servesWaterfall: false })
    const own = `${files}  context?: string;\n`
    const candidate = await pack(work, manifest('1.0.1'), workspace({ own }))
    const result = await admit(env, candidate)
    expect(result.output).toContain('@fixture/workspace@1.0.1 needs a major bump over 1.0.0')
    expect(result.admitted).toBe(false)
  })
})

describe('release admission for a callable projected from a local factory', () => {
  const selected = 'reserve(recover: (value: string) => boolean): Promise<string>;'
  const property = "readonly reserved?: ReturnType<typeof factory>['reserve'];"
  const declarations = (member: string, field: string, extra = '', base = 'Base') =>
    `interface Base { ready(): void; kind: 'ready'; }
declare function factory(): ${base} & { ${member} ${extra} };
export interface Handle { ${field} }`

  const cases = [
    { change: 'an unrelated sibling', member: selected, extra: 'notes(): void;', admitted: true },
    {
      change: 'a different result',
      member: selected.replace('Promise<string>', 'Promise<number>'),
    },
    { change: 'a removed property', field: '' },
    { change: 'a missing selected member', member: '' },
    { change: 'a required property', field: property.replace('?:', ':') },
    { change: 'a writable property', field: property.replace('readonly ', '') },
    {
      change: 'a changed callback parameter',
      member: selected.replace('value: string', 'value: number'),
    },
    { change: 'an overload', extra: 'reserve(): Promise<number>;' },
    { change: 'an overlapping intersection', base: 'Base & { reserve(): number; }' },
    { change: 'conflicting sibling discriminants', extra: "kind: 'stopped';" },
    { change: 'an opaque intersection', base: 'Record<string, unknown>' },
  ]

  it.each(cases)('checks $change on packed declarations', async (edit) => {
    const { work, env, registry } = await setup()
    const name = '@fixture/projection'
    const manifest = (version: string) => ({
      name,
      version,
      exports: { '.': { types: './dist/index.d.ts' } },
    })
    const previous = await pack(work, manifest('1.0.0'), declarations(selected, property))
    registry.publish(name, '1.0.0', await readFile(previous))
    const candidate = await pack(
      work,
      manifest('1.0.1'),
      declarations(edit.member ?? selected, edit.field ?? property, edit.extra, edit.base),
    )
    const result = await admit(env, candidate)
    expect(result.output).toContain(edit.admitted ? 'admitted over 1.0.0' : 'needs a major bump')
    if (!edit.admitted) expect(result.output).toContain('Handle')
    expect(result.admitted).toBe(Boolean(edit.admitted))
  })
})
