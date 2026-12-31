#!/usr/bin/env node
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { assessCapacity, deriveCapacityTarget } from './lib/full-capacity-acceptance.mjs'

const usage = 'Usage: pnpm capacity:assess [--plan] DIRECTORY [OBSERVATION.json ...]'
const args = process.argv.slice(2)
if (args[0] === '--help') {
  console.log(usage)
  console.log('Read contract.json, capacity.json and observation.json from DIRECTORY. See conformance/capacity/README.md.')
  process.exit(0)
}
const plan = args[0] === '--plan'
const [directory, ...paths] = plan ? args.slice(1) : args
try {
  if (!directory || (plan && paths.length)) throw new Error(usage)
  const root = await realpath(directory)
  async function read(path) {
    const file = await realpath(resolve(root, path))
    const name = relative(root, file)
    if (isAbsolute(name) || name.split(sep)[0] === '..' || !(await stat(file)).isFile()) {
      throw new Error('expected a regular file inside the evidence directory')
    }
    return readFile(file)
  }
  const json = async (path) => JSON.parse((await read(path)).toString('utf8'))
  const contract = await json('contract.json')
  const capacity = await json('capacity.json')
  if (plan) {
    const result = deriveCapacityTarget(contract, capacity)
    console.log(JSON.stringify(result, null, 2))
    if (!result.target) process.exitCode = 2
  } else {
    const observations = await Promise.all((paths.length ? paths : ['observation.json']).map(json))
    if (observations.some((item) => !Number.isFinite(Date.parse(item.observedAt)))) {
      throw new Error('every observation needs a timestamp')
    }
    observations.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))
    const last = observations.at(-1)
    if (observations.some((item) => item.contractDigest !== last.contractDigest)) {
      throw new Error('observations belong to different contracts')
    }
    const result = await assessCapacity(contract, capacity, {
      ...last,
      samples: observations.flatMap((item) => item.samples ?? []),
      observationErrors: observations.flatMap((item) => item.observationErrors ?? []),
      recoveries: observations.flatMap((item) => item.recoveries ?? []),
    }, read)
    console.log(JSON.stringify(result, null, 2))
    process.exitCode = { pass: 0, fail: 1, incomplete: 2 }[result.verdict]
  }
} catch (error) {
  console.error(JSON.stringify({ verdict: 'incomplete', error: error.message }))
  process.exitCode = 2
}
