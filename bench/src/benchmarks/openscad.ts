/**
 * The OpenSCAD engine both CAD judges run. Builds of OpenSCAD export the same source as slightly
 * different meshes, and one may compile what another refuses. Every score names its build in `raw`
 * and in `notes`, the part of an evaluation that a benchmark run keeps.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Run openscad under xvfb (it wants a GL context even headless). `-a` picks a free display. */
export async function openscad(
  args: string[],
  cwd: string,
  timeout: number,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('xvfb-run', ['-a', 'openscad', ...args], {
    cwd,
    maxBuffer: 1024 * 1024 * 64,
    timeout,
  })
}

async function readVersion(): Promise<string> {
  const { stdout, stderr } = await openscad(['--version'], process.cwd(), 30_000)
  // It prints `OpenSCAD version 2021.01` on stderr.
  return `${stdout}\n${stderr}`.match(/OpenSCAD version (\S+)/)?.[1] ?? 'unknown'
}

let version: Promise<string> | undefined

/** The installed build, read once per process; `unknown` when it does not say. */
export function openscadVersion(): Promise<string> {
  version ??= readVersion().catch(() => {
    version = undefined
    return 'unknown'
  })
  return version
}

/** Refuse a run whose judge cannot start. `command` is the one that judge runs. */
export async function openscadPreflight(benchmark: string, command: string): Promise<void> {
  try {
    await readVersion()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(
      `${benchmark} preflight failed: ${msg}\n` +
        'Fix: install OpenSCAD + Xvfb (Debian/Ubuntu: sudo apt-get install -y openscad xvfb). ' +
        `The judge runs \`xvfb-run -a openscad ${command}\` — both must be on PATH.`,
    )
  }
}
