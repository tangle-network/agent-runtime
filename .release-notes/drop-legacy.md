type: major
---
Removed old spellings, and exports that no Tangle repository used. Runs, journals and delegation files that 17.x stored still load.

**Replace**
- `ToolLoopResult.cappedOut`: read `stopReason !== 'completed'`.
- `metadata.secretEnv` on a profile's MCP server: declare each secret as `env.NAME = { kind: 'secret-ref', key: 'KEY_NAME' }`. When Runtime starts the stdio server itself, on the same host (`materializeLocalMcp`), it refuses a profile that still has the map and gives that instruction. Nothing else in Runtime has read the map, so check your other profiles yourself. `mcpSecretEnvMetadataKey`, `secretEnvOfMcpServer` and `resolveSecretEnv` are gone from `/kernel`.
- `padSpanId` and `padTraceId` from the root: import `toW3CSpanId` and `toW3CTraceId` from `@tangle-network/agent-trace-contract`.
- `resolveSpawnResourcePaths(profile, '/a/directory')`: pass `hostDirectoryReader('/a/directory')`, now exported from `/mcp`. It is the reader a directory string got before: it refuses paths outside the directory and files over the size limit.
- `hint` when `spawn_worker` refuses a `continuity`: read `reason`, which holds the same sentence.
- `detachedSessionDelegate`, `runDetachedTurn` and `createInProcessExecutor` from `/mcp`: use `worktreeFanout` (`/kernel`) in a local repository, and `delegate` or `createCoordinationTools` for workers in a sandbox.
- `runGraphWithTestBrain` and `RunGraphTestOptions` from `/testing`: use `runGraph` and `RunGraphOptions` from `/kernel` with the same `brain`. `runGraph` needs a `backend` or `makeLeafAgent`; with neither, it uses CLI Bridge from the environment or refuses.
- `createSandboxAct` from `/agent`: stream the profile with `createSandboxPromptBackend` from the root, or run it with `supervise` (`/kernel`).

**Gone without a replacement**
- `/mcp`: `CoderDelegate`, `CoderReview`, `CoderReviewer`, `CoderTask`, `DelegateRunCtx`, `DetachedSessionDelegateOptions`, `DetachedTurn`, `DetachedWinnerSelection`, `InProcessExecutorOptions`, `RunDetachedTurnOptions`, `composeLoopTraceEmitters`.
- `/agent`: `CreateSandboxActOptions`, `SandboxActComposeOverrides`.
- `/kernel`: `BoxSurfaceReaderOptions`, `CompletionAnalyst`, `CompletionEvidence`, `CompletionPolicy`, `CompletionVerdict`, `CopyOptions`, `EVIDENCE_MAX_CHARS`, `HarvestSurfaceDiffsOptions`, `NOTE_MAX_CHARS`, `SandboxEvidenceReceipt`, `SurfaceDiff`, `SurfaceReadBox`, `SurfaceReadOutcome`, `SurfaceReader`, `TrajectoryAnalysis`, `UntrackedCopyStats`, `VERIFY_TAIL_CHARS`, `WatchedSurface`, `WorkerEvidenceInput`, `analyzeTrace`, `boxSurfaceReader`, `closingWorkerNote`, `completionAuthorizes`, `composeWorkerEvidence`, `copyUntrackedIntoClone`, `deterministicCompletion`, `fsSurfaceReader`, `harvestSurfaceDiffs`, `jjWorkspace`, `sentinelCompletion`, `settledWorkerOut`, `stopSentinel`, `withUntrackedArtifacts`.
- `legacySupervisorRunDir`, and reading `.loops/supervisor` in `loadTopSnapshot`. Runtime has written `.agent/supervisor` since 0.111. To see an older run, move its folder there; `agent-runtime-top` says so when it finds `.loops/supervisor`.
