import { resolve } from 'node:path'
import { defineConfig, type TestProjectInlineConfiguration } from 'vitest/config'
import { HANG_BOUND_MS } from './tests/helpers/observable-state'

// `_wt/` is where this repo's agents park git worktrees for other branches. A worktree holds a
// full checkout, so leaving it collectable runs another branch's tests against THIS branch's
// source and reports their failures as ours.
const exclude = ['**/node_modules/**', 'dist/**', 'bench/**', '**/.claude/worktrees/**', '**/_wt/**']

// The placement-capacity proofs read RUNTIME_FULL_PLACEMENT_WINDOWS. With it set they wait out the
// SDK's and Runtime's default placement windows (8 to 20 minutes of outage, little CPU), so
// release:check:suite runs this project beside the parallel one (scripts/run-beside.mjs),
// after a build: provider-retained-observation-http loads dist/.
const placementWindows = [
  'tests/integration/placement-capacity-deadline.test.ts',
  'tests/integration/placement-capacity-room.test.ts',
  'tests/integration/provider-retained-observation-http.test.ts',
]

// Keep the process/deadline suites and the whole real-subprocess contention class out of the
// parallel pool. They spawn real OS processes (seat-pause spawn+poll, the tangle Sandbox provider,
// the in-place CLI harness) and gate on output in `expect.poll` windows; under pool contention
// a starved subprocess misses the window or a shared-file `JSON.parse(readFile())` reads a torn write
// ("Unexpected end of JSON input"). They run after the pool drains, never beside it; assertions kept.
// Heavy-but-robust resume/kill suites (durability/*, runtime/supervisor-*) stay in the pool — they
// tolerate process-death timing and serializing them would lengthen the serial wall past baseline.
//
// Keep the latency, lease and memory measurements together: release:check:latency runs them alone,
// and release:check:queues runs the other three queues in separate Vitest processes.
// Within one process, projects with the same groupOrder share one worker limit.
const serial = [
  // The archive qualification writes about 9 GiB when it cannot use tmpfs. Other tests fsync.
  'tests/candidate-workspace-streaming-memory.test.ts',
  // Measures event-loop delay while replaying about 500 MB of run blobs; contention skews it.
  'tests/durability/sql-blob-replay-event-loop.test.ts',
  // A real lock holder must run before the writer's stall timer expires.
  'tests/durability/durable-writer-progress.test.ts',
  // Two derive processes contend for one key under a 2 s lease; a starved holder misses its
  // heartbeats and is taken over, which the case that proves one computation then reports.
  'tests/durability/derive-contention.test.ts',
  // Knowledge activation hashes and restores real snapshots. Concurrent filesystem suites
  // exhausted its time bound before the explicit-default and research restores finished.
  'tests/knowledge-improvement-job.test.ts',
  // These exercise a bounded trainer subprocess and the viewer's discovery latency.
  'tests/profile-training.test.ts',
  'tests/integration/top-web.test.ts',
  'tests/integration/deadline-wake-process.test.ts',
  // The root must accept its child's hand-in before their shared 20-second deadline.
  'tests/kernel/accepted-result-settles.test.ts',
  // The restart case must renew its lease in the original 15-second run.
  'tests/integration/runtime-secret-bindings.test.ts',
  // Recovery must keep the original child deadline across two controllers and a real disk fault.
  'tests/integration/supervise-journal-outage.test.ts',
  // The lease race starts real processes and the paired matrix fsyncs every result.
  'tests/candidate-execution-claim.test.ts',
]

// Wall in seconds on a Sandbox gate, from the 16 Dec release:check measurement.
const serialA = [
  'tests/integration/provider-graph-json.test.ts', // 328
  'tests/integration/provider-manager-startup-steer.test.ts', // 34
  'tests/integration/child-admission-grant.test.ts', // 12
  'tests/integration/typed-driver-attempts.test.ts',
  'tests/integration/seat-pause-retained.test.ts',
  'tests/kernel/run-registry-persistence.test.ts',
  'tests/integration/seat-pause-native-reentry.test.ts',
  'tests/integration/coordination-control-http.test.ts',
  'tests/kernel/provider-executor-composition.test.ts',
  'tests/integration/keyed-completion-observation.test.ts',
  'tests/integration/retained-tail-window.test.ts',
]
// These seats and deadlines start their clocks before the on-disk supervisor is ready.
// Filesystem contention can spend the reset window before the first refusal is recorded.
const serialB = [
  'tests/integration/repeated-driver-refusals.test.ts', // 216
  'tests/integration/supervise-parking.test.ts', // 48
  'tests/integration/retained-interactive-delegation.test.ts',
  'tests/improvement-cycle.test.ts',
  'tests/kernel/leaf-unavailable-pause.test.ts',
  'tests/integration/graph-file.test.ts',
  'tests/integration/eager-manager-custody.test.ts',
  'tests/integration/seat-pause-owner-floor.test.ts',
  'tests/integration/codex-usage-limit-pause.test.ts',
  'tests/integration/seat-pause-admission.test.ts',
  'tests/integration/eager-child-settlement.test.ts',
  'tests/integration/recovered-leaf-custody.test.ts',
  'tests/integration/stored-graph-command.test.ts',
  'tests/integration/flow-model-admission.test.ts',
]
const serialC = [
  'tests/integration/uncertain-create-identity.test.ts', // 178
  'tests/integration/provider-trace-root.integration.test.ts', // 101
  'tests/runtime/retained-capture-resume.test.ts', // 74
  'tests/integration/retained-silence.test.ts',
  'tests/integration/pursuit-versions-http.test.ts',
  'tests/integration/profile-config-preallocation.test.ts',
  'tests/integration/seat-pause-crash.test.ts',
  'tests/integration/supervise-native-control-cancel.test.ts',
  'tests/agentic-generator.test.ts',
  'tests/kernel/in-place-cli-executor.test.ts',
  'tests/integration/runtime-live-trace.test.ts',
  'tests/integration/custom-driver-seats.test.ts',
]
const serialQueues = [...serialA, ...serialB, ...serialC]

// The default test command runs all projects in one process and keeps the serial limit.
const serialQueue = (
  name: string,
  include: string[],
  groupOrder: number,
): TestProjectInlineConfiguration => ({
  extends: true,
  plugins: [
    {
      name: `${name}-file-limit`,
      configureVitest({ project }) {
        // Vitest 5 applies the runner's worker ceiling after resolving fileParallelism.
        project.config.maxWorkers = 1
      },
    },
  ],
  test: { name, include, exclude, fileParallelism: false, sequence: { groupOrder } },
})

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@tangle-network\/agent-runtime$/,
        replacement: resolve(__dirname, 'src/index.ts'),
      },
      {
        find: /^@tangle-network\/agent-runtime\/kernel$/,
        replacement: resolve(__dirname, 'src/runtime/index.ts'),
      },
      {
        find: /^@tangle-network\/agent-runtime\/testing$/,
        replacement: resolve(__dirname, 'src/testing/index.ts'),
      },
      {
        find: /^@tangle-network\/agent-runtime\/tui$/,
        replacement: resolve(__dirname, 'src/tui/index.ts'),
      },
    ],
  },
  test: {
    // `test:affected` runs `vitest run --changed <merge base>`. A change to any of these files can
    // move every test without appearing in a test's import graph, so it runs the whole suite.
    forceRerunTriggers: [
      '**/package.json',
      '**/pnpm-lock.yaml',
      '**/pnpm-workspace.yaml',
      '**/vitest.config.*',
      '**/vite.config.*',
      '**/tsconfig*.json',
      '**/tsdown.config.*',
    ],
    // Several suites drive real fixtures + canonical digests; the full parallel pool inflates
    // their wall time under shared-runner contention. 60s absorbs it; a genuine hang still trips.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // `expect.poll` waits for a state; its timeout only names a hang. Vitest's 1 s default stood in
    // for the state's arrival and failed while it was on its way on a loaded gate host.
    expect: { poll: { timeout: HANG_BOUND_MS } },
    // `gate: test-run {json}` after each run: beelink-gate ends a red whose every failure is a
    // timing ceiling (tests/helpers/timing-ceiling.ts) under host CPU pressure as inconclusive.
    reporters: ['default', './tests/helpers/gate-test-run-reporter.ts'],
    projects: [
      {
        extends: true,
        test: {
          name: 'parallel',
          exclude: [...exclude, ...serial, ...serialQueues, ...placementWindows],
        },
      },
      { extends: true, test: { name: 'placement-windows', include: placementWindows, exclude } },
      serialQueue('serial', serial, 1),
      serialQueue('serial-a', serialA, 2),
      serialQueue('serial-b', serialB, 2),
      serialQueue('serial-c', serialC, 2),
    ],
  },
})
