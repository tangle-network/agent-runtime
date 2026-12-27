#!/usr/bin/env node
// Run every command at once, each in its own process so Vitest cannot share a worker pool.
// The first failure stops the others and is this command's exit code.
import { spawn } from 'node:child_process'

const commands = process.argv.slice(2)
if (commands.length < 2 || commands.some((command) => !command)) {
  console.error("usage: node scripts/run-beside.mjs '<command>' '<command>' ['<command>' ...]")
  process.exit(2)
}

const running = new Set()
let failure = 0
function stop(code) {
  if (failure) return
  failure = code
  for (const child of running) {
    if (!child.pid) continue
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch (error) {
      if (error.code !== 'ESRCH') console.error(error)
    }
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(130))

function run(command) {
  return new Promise((resolve) => {
    if (failure) return resolve()
    // The release script supplies plain, space-separated arguments. Never evaluate a shell.
    const [file, ...args] = command.split(' ')
    const child = spawn(file, args, { detached: true, stdio: 'inherit' })
    running.add(child)
    console.log(`run-beside: start ${command}`)
    child.once('error', (error) => {
      console.error(error)
      stop(1)
    })
    child.once('close', (code, signal) => {
      running.delete(child)
      console.log(`run-beside: exit ${code ?? signal} ${command}`)
      if (code !== 0) stop(code ?? 128)
      resolve()
    })
  })
}

await Promise.all(commands.map(run))
process.exitCode = failure
