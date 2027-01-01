[**@tangle-network/agent-runtime**](README.md)

***

[@tangle-network/agent-runtime](README.md) / candidate-execution

# candidate-execution

**`Experimental`**

`@tangle-network/agent-runtime/candidate-execution` — sealed candidate bundles
plus the isolated prepare/execute/finalize/recover lifecycle around them.

## Classes

### FileAgentCandidateExecutionClaimStore

**`Experimental`**

Cross-process lifecycle implemented as fsynced, create-if-absent records.

#### Implements

- [`AgentCandidateExecutionClaimStore`](#agentcandidateexecutionclaimstore)

#### Constructors

##### Constructor

> **new FileAgentCandidateExecutionClaimStore**(`options`): [`FileAgentCandidateExecutionClaimStore`](#fileagentcandidateexecutionclaimstore)

**`Experimental`**

###### Parameters

###### options

[`FileAgentCandidateExecutionClaimStoreOptions`](#fileagentcandidateexecutionclaimstoreoptions)

###### Returns

[`FileAgentCandidateExecutionClaimStore`](#fileagentcandidateexecutionclaimstore)

#### Methods

##### tryClaim()

> **tryClaim**(`requested`): `Promise`\<[`AgentCandidateExecutionClaimResult`](#agentcandidateexecutionclaimresult)\>

**`Experimental`**

###### Parameters

###### requested

[`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim)

###### Returns

`Promise`\<[`AgentCandidateExecutionClaimResult`](#agentcandidateexecutionclaimresult)\>

###### Implementation of

[`AgentCandidateExecutionClaimStore`](#agentcandidateexecutionclaimstore).[`tryClaim`](#tryclaim-1)

##### getAttempt()

> **getAttempt**(`requestedAttempt`): `Promise`\<[`AgentCandidateExecutionAttemptRecord`](#agentcandidateexecutionattemptrecord) \| `undefined`\>

**`Experimental`**

###### Parameters

###### requestedAttempt

[`AgentCandidateExecutionAttemptRef`](#agentcandidateexecutionattemptref)

###### Returns

`Promise`\<[`AgentCandidateExecutionAttemptRecord`](#agentcandidateexecutionattemptrecord) \| `undefined`\>

###### Implementation of

[`AgentCandidateExecutionClaimStore`](#agentcandidateexecutionclaimstore).[`getAttempt`](#getattempt-1)

##### markCandidateMayRun()

> **markCandidateMayRun**(`requestedLease`): `Promise`\<[`AgentCandidateExecutionPhaseResult`](#agentcandidateexecutionphaseresult)\>

**`Experimental`**

Persist the point after which candidate code may have run.

###### Parameters

###### requestedLease

[`AgentCandidateExecutionLease`](#agentcandidateexecutionlease)

###### Returns

`Promise`\<[`AgentCandidateExecutionPhaseResult`](#agentcandidateexecutionphaseresult)\>

###### Implementation of

[`AgentCandidateExecutionClaimStore`](#agentcandidateexecutionclaimstore).[`markCandidateMayRun`](#markcandidatemayrun-1)

##### stageTerminal()

> **stageTerminal**(`requestedLease`, `result`): `Promise`\<[`AgentCandidateExecutionStageResult`](#agentcandidateexecutionstageresult)\>

**`Experimental`**

Fsync the complete terminal record into the durable outbox.

###### Parameters

###### requestedLease

[`AgentCandidateExecutionLease`](#agentcandidateexecutionlease)

###### result

[`AgentCandidateExecutionTerminalResult`](#agentcandidateexecutionterminalresult)

###### Returns

`Promise`\<[`AgentCandidateExecutionStageResult`](#agentcandidateexecutionstageresult)\>

###### Implementation of

[`AgentCandidateExecutionClaimStore`](#agentcandidateexecutionclaimstore).[`stageTerminal`](#stageterminal-1)

##### finish()

> **finish**(`requestedLease`, `requestedTerminalDigest`): `Promise`\<[`AgentCandidateExecutionFinishResult`](#agentcandidateexecutionfinishresult)\>

**`Experimental`**

Publish exactly the staged terminal identified by `terminalDigest`.

###### Parameters

###### requestedLease

[`AgentCandidateExecutionLease`](#agentcandidateexecutionlease)

###### requestedTerminalDigest

`` `sha256:${string}` ``

###### Returns

`Promise`\<[`AgentCandidateExecutionFinishResult`](#agentcandidateexecutionfinishresult)\>

###### Implementation of

[`AgentCandidateExecutionClaimStore`](#agentcandidateexecutionclaimstore).[`finish`](#finish-1)

##### recoverExpired()

> **recoverExpired**(`requestedAttempt`, `evidence`): `Promise`\<[`AgentCandidateExecutionFinishResult`](#agentcandidateexecutionfinishresult)\>

**`Experimental`**

Write a failed terminal only after the lease expired and a trusted worker
independently proved process death plus model and memory closure.

###### Parameters

###### requestedAttempt

[`AgentCandidateExecutionAttemptRef`](#agentcandidateexecutionattemptref)

###### evidence

[`AgentCandidateExecutionRecoveryEvidence`](#agentcandidateexecutionrecoveryevidence)

###### Returns

`Promise`\<[`AgentCandidateExecutionFinishResult`](#agentcandidateexecutionfinishresult)\>

###### Implementation of

[`AgentCandidateExecutionClaimStore`](#agentcandidateexecutionclaimstore).[`recoverExpired`](#recoverexpired-1)

## Interfaces

### WorkspaceScanLimits

**`Experimental`**

The per-scan caps a bounded capture applies.

#### Properties

##### maxFiles

> `readonly` **maxFiles**: `number`

**`Experimental`**

##### maxFileBytes

> `readonly` **maxFileBytes**: `number`

**`Experimental`**

##### maxTotalFileBytes

> `readonly` **maxTotalFileBytes**: `number`

**`Experimental`**

***

### WorkspaceScanOptions

**`Experimental`**

What a workspace scan reads and how it records a file's permission bits.

#### Properties

##### signal?

> `readonly` `optional` **signal?**: `AbortSignal`

**`Experimental`**

##### allowSymlinks?

> `readonly` `optional` **allowSymlinks?**: `boolean`

**`Experimental`**

Capture contained symbolic links as exact target bytes in a Git workspace.

##### ignoredProtectedRootEntries?

> `readonly` `optional` **ignoredProtectedRootEntries?**: readonly (`".git"` \| `".sidecar"`)[]

**`Experimental`**

##### excludedPaths?

> `readonly` `optional` **excludedPaths?**: readonly `string`[]

**`Experimental`**

Root-relative files or directories left out, each by its exact path (`__retention__` or
`__retention__/sessions/<id>`). A verify of the same root must name the same paths.

##### limits?

> `readonly` `optional` **limits?**: [`WorkspaceScanLimits`](#workspacescanlimits)

**`Experimental`**

##### selectedPaths?

> `readonly` `optional` **selectedPaths?**: readonly `string`[]

**`Experimental`**

Scan only these root-relative files, pruning every unrelated directory.

##### portableTree?

> `readonly` `optional` **portableTree?**: `boolean`

**`Experimental`**

Record Git's two file modes instead of the filesystem's exact permission bits: `0o755` when
any execute bit is set, `0o644` otherwise. A checkout umask then cannot move a manifest
digest, while a real permission change still does.

This is the normalization `readCandidateGitTreeFiles` already applies to a Git tree
(`100644`/`100755`), so one tree scanned from disk and the same tree read out of Git produce
the same manifest. Off by default: the flag changes the digest, so a capture and the verify
that checks it must agree on it.

***

### AgentCandidateCodeSurfaceSource

**`Experimental`**

The only accepted path from an agent-eval code candidate to executable bytes.

#### Properties

##### kind

> **kind**: `"code-surface"`

**`Experimental`**

##### surface

> **surface**: `CodeSurface`

**`Experimental`**

##### repository

> **repository**: `AgentCandidateGitHubRepository`

**`Experimental`**

##### worktreeDir?

> `optional` **worktreeDir?**: `string`

**`Experimental`**

Optional parent directory used to resolve a relative `surface.worktreeRef`.

***

### BuildAgentCandidateBundleInput

**`Experimental`**

Complete measured surfaces and execution policy compiled into one candidate bundle.

#### Properties

##### profile

> **profile**: [`AgentCandidateProfileSource`](#agentcandidateprofilesource)

**`Experimental`**

##### code

> **code**: [`AgentCandidateCodeSource`](#agentcandidatecodesource)

**`Experimental`**

##### execution

> **execution**: `AgentCandidateExecution`

**`Experimental`**

##### knowledge?

> `optional` **knowledge?**: `AgentCandidateKnowledge`

**`Experimental`**

##### memory

> **memory**: `AgentCandidateMemoryPolicy`

**`Experimental`**

***

### AgentCandidatePreparationEvidence

**`Experimental`**

#### Properties

##### executionPlan

> `readonly` **executionPlan**: `AgentCandidateArtifactRef`

**`Experimental`**

##### materializationReceipt

> `readonly` **materializationReceipt**: `AgentCandidateArtifactRef`

**`Experimental`**

***

### FileAgentCandidateExecutionClaimStoreOptions

**`Experimental`**

#### Properties

##### directory

> **directory**: `string`

**`Experimental`**

Evaluator-owned directory shared by every process allowed to execute candidates.

##### now?

> `optional` **now?**: () => `number`

**`Experimental`**

Testable evaluator clock; defaults to `Date.now`.

###### Returns

`number`

***

### AgentCandidateExecutionCleanupHandles

**`Experimental`**

Non-secret identities a trusted recovery worker needs to close an abandoned attempt.

#### Properties

##### preparationId

> `readonly` **preparationId**: `string`

**`Experimental`**

##### modelGrantDigest

> `readonly` **modelGrantDigest**: `` `sha256:${string}` ``

**`Experimental`**

##### resolvedModel

> `readonly` **resolvedModel**: `AgentCandidateResolvedModel`

**`Experimental`**

##### traceRunId

> `readonly` **traceRunId**: `string`

**`Experimental`**

##### cleanupTimeoutMs

> `readonly` **cleanupTimeoutMs**: `number`

**`Experimental`**

##### memory?

> `readonly` `optional` **memory?**: `object`

**`Experimental`**

###### accessDigest

> `readonly` **accessDigest**: `` `sha256:${string}` ``

###### effectiveNamespace

> `readonly` **effectiveNamespace**: `string`

***

### AgentCandidateExecutionClaim

**`Experimental`**

Immutable signed identity stored for one execution attempt.

#### Properties

##### executionId

> `readonly` **executionId**: `string`

**`Experimental`**

##### attempt

> `readonly` **attempt**: `number`

**`Experimental`**

##### maxAttempts

> `readonly` **maxAttempts**: `number`

**`Experimental`**

##### retryPolicy

> `readonly` **retryPolicy**: `"none"` \| `"pre-model-infrastructure-only"`

**`Experimental`**

##### bundleDigest

> `readonly` **bundleDigest**: `` `sha256:${string}` ``

**`Experimental`**

##### executionPlanDigest

> `readonly` **executionPlanDigest**: `` `sha256:${string}` ``

**`Experimental`**

##### preparationEvidence

> `readonly` **preparationEvidence**: [`AgentCandidatePreparationEvidence`](#agentcandidatepreparationevidence)

**`Experimental`**

Durable canonical bytes needed to reconstruct the signed preparation.

##### retryLineageDigest

> `readonly` **retryLineageDigest**: `` `sha256:${string}` ``

**`Experimental`**

Frozen plan identity with only attempt number and per-attempt grant identity normalized.

##### leaseExpiresAtMs

> `readonly` **leaseExpiresAtMs**: `number`

**`Experimental`**

The winning lease stops authorizing a new terminal write at this instant.

##### resultTimeoutMs

> `readonly` **resultTimeoutMs**: `number`

**`Experimental`**

Frozen budget for task verification, executable grading, and receipt construction.

##### cleanup

> `readonly` **cleanup**: [`AgentCandidateExecutionCleanupHandles`](#agentcandidateexecutioncleanuphandles)

**`Experimental`**

Non-secret handles retained so an expired attempt can be closed and reconciled.

***

### AgentCandidateExecutionLease

**`Experimental`**

Secret capability required to finish the acquired attempt.

#### Properties

##### executionId

> `readonly` **executionId**: `string`

**`Experimental`**

##### attempt

> `readonly` **attempt**: `number`

**`Experimental`**

##### token

> `readonly` **token**: `string`

**`Experimental`**

##### expiresAtMs

> `readonly` **expiresAtMs**: `number`

**`Experimental`**

***

### AgentCandidateExecutionRecoveryEvidence

**`Experimental`**

Trusted, independently observed closure facts for one expired winning lease.

#### Properties

##### failureClass

> `readonly` **failureClass**: [`AgentCandidateExecutionFailureClass`](#agentcandidateexecutionfailureclass)

**`Experimental`**

##### usage

> `readonly` **usage**: `AgentCandidateFixedSpend`

**`Experimental`**

##### modelSettlement

> `readonly` **modelSettlement**: `AgentCandidateArtifactRef`

**`Experimental`**

##### failureEvidence?

> `readonly` `optional` **failureEvidence?**: `AgentCandidateArtifactRef`

**`Experimental`**

##### process

> `readonly` **process**: `object`

**`Experimental`**

###### stopped

> `readonly` **stopped**: `true`

###### executionPlanDigest

> `readonly` **executionPlanDigest**: `` `sha256:${string}` ``

##### model

> `readonly` **model**: `object`

**`Experimental`**

###### closed

> `readonly` **closed**: `true`

###### preparationId

> `readonly` **preparationId**: `string`

###### grantDigest

> `readonly` **grantDigest**: `` `sha256:${string}` ``

##### memory?

> `readonly` `optional` **memory?**: `object`

**`Experimental`**

###### closed

> `readonly` **closed**: `true`

###### preparationId

> `readonly` **preparationId**: `string`

###### accessDigest

> `readonly` **accessDigest**: `` `sha256:${string}` ``

###### effectiveNamespace

> `readonly` **effectiveNamespace**: `string`

***

### AgentCandidateExecutionAttemptRef

**`Experimental`**

#### Properties

##### executionId

> `readonly` **executionId**: `string`

**`Experimental`**

##### attempt

> `readonly` **attempt**: `number`

**`Experimental`**

***

### AgentCandidateExecutionAttemptRecord

**`Experimental`**

Persisted state available to a fresh trusted recovery worker after a crash.

#### Properties

##### claim

> `readonly` **claim**: [`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim)

**`Experimental`**

##### phase

> `readonly` **phase**: [`AgentCandidateExecutionPhase`](#agentcandidateexecutionphase)

**`Experimental`**

##### staged?

> `readonly` `optional` **staged?**: [`AgentCandidateExecutionTerminalRecord`](#agentcandidateexecutionterminalrecord)

**`Experimental`**

Durable outbox content written before the terminal compare-and-set.

##### terminal?

> `readonly` `optional` **terminal?**: [`AgentCandidateExecutionTerminalRecord`](#agentcandidateexecutionterminalrecord)

**`Experimental`**

***

### AgentCandidateExecutionClaimStore

**`Experimental`**

Atomic one-shot store for candidate execution attempts.

Implementations must linearize both methods across every process sharing the
store. Terminal publication is deliberately two-step: `stageTerminal`
fsyncs the complete immutable outbox record, then `finish` publishes exactly
those staged bytes by digest. A crash between the two leaves recoverable
evidence rather than an ambiguous completed run.

#### Methods

##### tryClaim()

> **tryClaim**(`claim`): `Promise`\<[`AgentCandidateExecutionClaimResult`](#agentcandidateexecutionclaimresult)\>

**`Experimental`**

###### Parameters

###### claim

[`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim)

###### Returns

`Promise`\<[`AgentCandidateExecutionClaimResult`](#agentcandidateexecutionclaimresult)\>

##### getAttempt()

> **getAttempt**(`attempt`): `Promise`\<[`AgentCandidateExecutionAttemptRecord`](#agentcandidateexecutionattemptrecord) \| `undefined`\>

**`Experimental`**

###### Parameters

###### attempt

[`AgentCandidateExecutionAttemptRef`](#agentcandidateexecutionattemptref)

###### Returns

`Promise`\<[`AgentCandidateExecutionAttemptRecord`](#agentcandidateexecutionattemptrecord) \| `undefined`\>

##### markCandidateMayRun()

> **markCandidateMayRun**(`lease`): `Promise`\<[`AgentCandidateExecutionPhaseResult`](#agentcandidateexecutionphaseresult)\>

**`Experimental`**

Persist the point after which candidate code may have run.

###### Parameters

###### lease

[`AgentCandidateExecutionLease`](#agentcandidateexecutionlease)

###### Returns

`Promise`\<[`AgentCandidateExecutionPhaseResult`](#agentcandidateexecutionphaseresult)\>

##### stageTerminal()

> **stageTerminal**(`lease`, `result`): `Promise`\<[`AgentCandidateExecutionStageResult`](#agentcandidateexecutionstageresult)\>

**`Experimental`**

Fsync the complete terminal record into the durable outbox.

###### Parameters

###### lease

[`AgentCandidateExecutionLease`](#agentcandidateexecutionlease)

###### result

[`AgentCandidateExecutionTerminalResult`](#agentcandidateexecutionterminalresult)

###### Returns

`Promise`\<[`AgentCandidateExecutionStageResult`](#agentcandidateexecutionstageresult)\>

##### finish()

> **finish**(`lease`, `terminalDigest`): `Promise`\<[`AgentCandidateExecutionFinishResult`](#agentcandidateexecutionfinishresult)\>

**`Experimental`**

Publish exactly the staged terminal identified by `terminalDigest`.

###### Parameters

###### lease

[`AgentCandidateExecutionLease`](#agentcandidateexecutionlease)

###### terminalDigest

`` `sha256:${string}` ``

###### Returns

`Promise`\<[`AgentCandidateExecutionFinishResult`](#agentcandidateexecutionfinishresult)\>

##### recoverExpired()

> **recoverExpired**(`attempt`, `evidence`): `Promise`\<[`AgentCandidateExecutionFinishResult`](#agentcandidateexecutionfinishresult)\>

**`Experimental`**

Write a failed terminal only after the lease expired and a trusted worker
independently proved process death plus model and memory closure.

###### Parameters

###### attempt

[`AgentCandidateExecutionAttemptRef`](#agentcandidateexecutionattemptref)

###### evidence

[`AgentCandidateExecutionRecoveryEvidence`](#agentcandidateexecutionrecoveryevidence)

###### Returns

`Promise`\<[`AgentCandidateExecutionFinishResult`](#agentcandidateexecutionfinishresult)\>

***

### DisposePreparedAgentCandidateOptions

**`Experimental`**

#### Properties

##### cleanupTimeoutMs?

> `optional` **cleanupTimeoutMs?**: `number`

**`Experimental`**

***

### ExactProcessCandidateExecutorOptions

**`Experimental`**

#### Properties

##### provider

> **provider**: `AgentEnvironmentProvider`

**`Experimental`**

##### resources

> **resources**: `AgentExactProcessResources`

**`Experimental`**

##### provisionTimeoutMs?

> `optional` **provisionTimeoutMs?**: `number`

**`Experimental`**

##### recoveryRetentionMs?

> `optional` **recoveryRetentionMs?**: `number`

**`Experimental`**

##### providerOptions?

> `optional` **providerOptions?**: `Record`\<`string`, `unknown`\>

**`Experimental`**

***

### ExecutePreparedAgentCandidateOptions

**`Experimental`**

#### Type Parameters

##### Format

`Format` *extends* [`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat) = `"experiment"`

#### Properties

##### executor

> **executor**: [`AgentCandidateExecutorPort`](#agentcandidateexecutorport)\<`Format`\>

**`Experimental`**

##### grader

> **grader**: [`AgentCandidateBenchmarkGraderPort`](#agentcandidatebenchmarkgraderport)

**`Experimental`**

##### outputArtifacts

> **outputArtifacts**: [`AgentCandidateOutputArtifactPort`](#agentcandidateoutputartifactport)

**`Experimental`**

##### traceStore

> **traceStore**: `TraceStore`

**`Experimental`**

##### claimStore

> **claimStore**: [`AgentCandidateExecutionClaimStore`](#agentcandidateexecutionclaimstore)

**`Experimental`**

Long-lived evaluator-owned store shared by every process that can run this benchmark.

##### cleanupTimeoutMs?

> `optional` **cleanupTimeoutMs?**: `number`

**`Experimental`**

Maximum time to prove process death and revoke protected access after a run ends.

##### resultTimeoutMs?

> `optional` **resultTimeoutMs?**: `number`

**`Experimental`**

Maximum time for task verification, executable grading, and receipt construction.

***

### AgentCandidateExecutionRoots

**`Experimental`**

Absolute container roots owned by one isolated candidate execution.

#### Properties

##### taskRoot

> `readonly` **taskRoot**: `string`

**`Experimental`**

##### candidateRoot?

> `readonly` `optional` **candidateRoot?**: `string`

**`Experimental`**

##### profileRoot?

> `readonly` `optional` **profileRoot?**: `string`

**`Experimental`**

Private runtime HOME used for agent-scoped profile files, when needed.

***

### CaptureAgentCandidateTaskPatchOptions

**`Experimental`**

#### Properties

##### repositoryRoot

> `readonly` **repositoryRoot**: `string`

**`Experimental`**

Evaluator-owned checkout at the admitted task base.

##### baseCommit

> `readonly` **baseCommit**: `string`

**`Experimental`**

##### baseTree

> `readonly` **baseTree**: `string`

**`Experimental`**

##### patch

> `readonly` **patch**: `Uint8Array`

**`Experimental`**

Exact binary diff captured after the candidate has stopped.

##### signal?

> `readonly` `optional` **signal?**: `AbortSignal`

**`Experimental`**

***

### LoadPreparedAgentCandidateGraphOptions

**`Experimental`**

#### Extends

- `Omit`\<[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions), `"cwd"` \| `"source"`\>

#### Properties

##### path

> `readonly` **path**: `string`

**`Experimental`**

Exact graph path inside the signed candidate workspace.

##### node

> `readonly` **node**: `string`

**`Experimental`**

Evaluator-selected node ID in the compiled topology, which must match the sealed profile.

##### bindKnowledge?

> `readonly` `optional` **bindKnowledge?**: (`knowledge`) => `unknown`

**`Experimental`**

The execution host turns the verified arm snapshot into its existing read-only binding.

###### Parameters

###### knowledge

[`PreparedAgentCandidateKnowledge`](#preparedagentcandidateknowledge)

###### Returns

`unknown`

##### signal?

> `readonly` `optional` **signal?**: `AbortSignal`

**`Experimental`**

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`signal`](runtime.md#signal-31)

##### params?

> `readonly` `optional` **params?**: `Readonly`\<`Record`\<`string`, `unknown`\>\>

**`Experimental`**

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`params`](runtime.md#params-1)

##### trigger?

> `readonly` `optional` **trigger?**: `Readonly`\<`Record`\<`string`, `unknown`\>\>

**`Experimental`**

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`trigger`](runtime.md#trigger)

##### seats?

> `readonly` `optional` **seats?**: readonly `AgentProfileSeat`[]

**`Experimental`**

Concrete Bridge inventory defaults, in preference order. No authentication is performed here.

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`seats`](runtime.md#seats)

##### seat?

> `readonly` `optional` **seat?**: `string`

**`Experimental`**

One CLI override for every agent node, at any depth (a maps item graph's nodes included),
 ahead of per-node options and authored seats.

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`seat`](runtime.md#seat-2)

##### nodeSeats?

> `readonly` `optional` **nodeSeats?**: `Readonly`\<`Record`\<`string`, `string` \| readonly `string`[]\>\>

**`Experimental`**

Per-node overrides, keyed by a node id at any depth or by the id a replicated node was
 written with (`prover` for `prover-1` to `prover-N`). An exact id wins over its group.

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`nodeSeats`](runtime.md#nodeseats)

##### resolveSeat?

> `readonly` `optional` **resolveSeat?**: (`seat`, `context`) => `AgentProfileSeat` \| `Promise`\<`AgentProfileSeat` \| `undefined`\> \| `undefined`

**`Experimental`**

Bridge-owned syntax, model and login resolution. Undefined marks an unavailable candidate;
 errors propagate unchanged. The loader does not parse aliases or reasoning effort.

###### Parameters

###### seat

`string` \| `undefined`

###### context

`Pick`\<[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions), `"cwd"` \| `"signal"`\> & `object`

###### Returns

`AgentProfileSeat` \| `Promise`\<`AgentProfileSeat` \| `undefined`\> \| `undefined`

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`resolveSeat`](runtime.md#resolveseat)

##### needs?

> `readonly` `optional` **needs?**: `Readonly`\<`Record`\<`string`, `AgentProfileConnection`\>\>

**`Experimental`**

Environment-owned provider-name bindings; files never carry Hub credentials.

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`needs`](runtime.md#needs)

##### resolveNeed?

> `readonly` `optional` **resolveNeed?**: (`provider`, `context`) => `AgentProfileConnection` \| `Promise`\<`AgentProfileConnection` \| `undefined`\> \| `undefined`

**`Experimental`**

Optional host resolution for providers without an own static binding. Calls may overlap;
the host owns coalescing, authentication and cancellation; errors propagate unchanged.

###### Parameters

###### provider

`string`

###### context

`Pick`\<[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions), `"cwd"` \| `"signal"`\> & `object`

###### Returns

`AgentProfileConnection` \| `Promise`\<`AgentProfileConnection` \| `undefined`\> \| `undefined`

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`resolveNeed`](runtime.md#resolveneed)

##### registry?

> `readonly` `optional` **registry?**: [`PromptRegistry`](runtime.md#promptregistry)

**`Experimental`**

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`registry`](runtime.md#registry-1)

##### analysts?

> `readonly` `optional` **analysts?**: [`AnalystRegistry`](runtime.md#analystregistry)

**`Experimental`**

###### Inherited from

[`LoadGraphFileOptions`](runtime.md#loadgraphfileoptions).[`analysts`](runtime.md#analysts)

***

### ProtectedAgentCandidateModelGrantContext

**`Experimental`**

Values available only while one protected model grant is active.

#### Properties

##### activation

> `readonly` **activation**: [`AgentCandidateProtectedModelActivation`](#agentcandidateprotectedmodelactivation)

**`Experimental`**

##### reservation

> `readonly` **reservation**: [`AgentCandidateProtectedModelReservation`](#agentcandidateprotectedmodelreservation)

**`Experimental`**

##### resolved

> `readonly` **resolved**: `AgentCandidateResolvedModel`

**`Experimental`**

***

### RunProtectedAgentCandidateModelGrantOptions

**`Experimental`**

Inputs for one protected grant scoped to one bounded caller unit.

#### Type Parameters

##### TResult

`TResult`

#### Properties

##### port

> `readonly` **port**: [`AgentCandidateModelPort`](#agentcandidatemodelport)

**`Experimental`**

Runtime port that validates and settles the evaluator-owned grant.

##### resolve

> `readonly` **resolve**: `object`

**`Experimental`**

Provider-neutral model request resolved before any grant is reserved.

###### requested

> **requested**: `string`

###### harness

> **harness**: `"opencode"` \| `"claude-code"` \| `"kimi-code"` \| `"codex"` \| `"amp"` \| `"factory-droids"` \| `"pi"` \| `"prime"` \| `"hermes"` \| `"openclaw"` \| `"nanoclaw"` \| `"nanocode"` \| `"exo"` \| `"acp"` \| `"cursor"` \| `"grok"` \| `"cli-base"` \| `"gemini"` \| `"github-copilot"` \| `"qwen-code"` \| `"deepseek-harness"` \| `"goose"` \| `"antigravity"` \| `"bionic"`

###### reasoningEffort

> **reasoningEffort**: `"medium"` \| `"none"` \| `"minimal"` \| `"low"` \| `"high"` \| `"xhigh"` \| `"ultracode"` \| `undefined`

##### reserve

> `readonly` **reserve**: [`AgentCandidateModelGrantRunReservationInput`](#agentcandidatemodelgrantrunreservationinput)

**`Experimental`**

One bounded unit's immutable identity, attempt, expiry, and limits.

##### deadlineAtMs

> `readonly` **deadlineAtMs**: `number`

**`Experimental`**

Must be no later than the reservation expiry.

##### execute

> `readonly` **execute**: (`context`) => `Promise`\<`TResult`\>

**`Experimental`**

Execute exactly one bounded unit while the activated environment is valid.

###### Parameters

###### context

[`ProtectedAgentCandidateModelGrantContext`](#protectedagentcandidatemodelgrantcontext)

###### Returns

`Promise`\<`TResult`\>

***

### RunProtectedAgentCandidateModelGrantResult

**`Experimental`**

Result and sealed settlement returned after one protected grant closes.

#### Type Parameters

##### TResult

`TResult`

#### Properties

##### value

> `readonly` **value**: `TResult`

**`Experimental`**

##### resolved

> `readonly` **resolved**: `AgentCandidateResolvedModel`

**`Experimental`**

##### reservation

> `readonly` **reservation**: [`AgentCandidateProtectedModelReservation`](#agentcandidateprotectedmodelreservation)

**`Experimental`**

##### settlement

> `readonly` **settlement**: [`AgentCandidateProtectedModelSettlement`](#agentcandidateprotectedmodelsettlement)

**`Experimental`**

***

### AgentCandidateModelGrantClient

**`Experimental`**

Narrow transport contract for a service that owns scoped model credentials
and the authoritative per-call usage ledger.

An HTTP client can bind these methods to control-plane endpoints. Keeping
transport out of the runtime prevents parent credentials, endpoint paths,
and retry policy from becoming part of the portable candidate contract.

#### Methods

##### reserve()

> **reserve**(`input`): `Promise`\<[`AgentCandidateProtectedModelReservation`](#agentcandidateprotectedmodelreservation)\>

**`Experimental`**

###### Parameters

###### input

###### executionId

`string`

###### preparationId

`string`

###### expiresAtMs

`number`

###### attempt

`AgentCandidateAttemptPolicy`

###### bundleDigest

`` `sha256:${string}` ``

###### resolved

`AgentCandidateResolvedModel`

###### limits

[`AgentCandidateModelLimits`](#agentcandidatemodellimits)

###### Returns

`Promise`\<[`AgentCandidateProtectedModelReservation`](#agentcandidateprotectedmodelreservation)\>

##### activate()

> **activate**(`input`): `Promise`\<[`AgentCandidateProtectedModelActivation`](#agentcandidateprotectedmodelactivation)\>

**`Experimental`**

###### Parameters

###### input

###### executionId

`string`

###### preparationId

`string`

###### grantDigest

`` `sha256:${string}` ``

###### resolved

`AgentCandidateResolvedModel`

###### deadlineAtMs

`number`

###### Returns

`Promise`\<[`AgentCandidateProtectedModelActivation`](#agentcandidateprotectedmodelactivation)\>

##### settle()

> **settle**(`input`): `Promise`\<[`AgentCandidateProtectedModelSettlement`](#agentcandidateprotectedmodelsettlement)\>

**`Experimental`**

###### Parameters

###### input

###### executionId

`string`

###### preparationId

`string`

###### grantDigest

`` `sha256:${string}` ``

###### resolved

`AgentCandidateResolvedModel`

###### reason

`"completed"` \| `"failed"` \| `"timeout"` \| `"replayed"` \| `"preparation-failed"` \| `"abandoned"`

###### Returns

`Promise`\<[`AgentCandidateProtectedModelSettlement`](#agentcandidateprotectedmodelsettlement)\>

***

### CreateProtectedAgentCandidateModelPortOptions

**`Experimental`**

#### Properties

##### client

> **client**: [`AgentCandidateModelGrantClient`](#agentcandidatemodelgrantclient)

**`Experimental`**

##### resolveModel

> **resolveModel**: (`input`) => `Promise`\<`AgentCandidateResolvedModel`\>

**`Experimental`**

Catalog/snapshot resolution stays separate from credential issuance.

###### Parameters

###### input

###### requested

`string`

###### harness

`"opencode"` \| `"claude-code"` \| `"kimi-code"` \| `"codex"` \| `"amp"` \| `"factory-droids"` \| `"pi"` \| `"prime"` \| `"hermes"` \| `"openclaw"` \| `"nanoclaw"` \| `"nanocode"` \| `"exo"` \| `"acp"` \| `"cursor"` \| `"grok"` \| `"cli-base"` \| `"gemini"` \| `"github-copilot"` \| `"qwen-code"` \| `"deepseek-harness"` \| `"goose"` \| `"antigravity"` \| `"bionic"`

###### reasoningEffort

`"medium"` \| `"none"` \| `"minimal"` \| `"low"` \| `"high"` \| `"xhigh"` \| `"ultracode"` \| `undefined`

###### Returns

`Promise`\<`AgentCandidateResolvedModel`\>

##### gatewayDomain

> **gatewayDomain**: `string`

**`Experimental`**

The only public DNS name candidate processes may reach for inference.

##### activationEnvNames

> **activationEnvNames**: readonly `string`[]

**`Experimental`**

Exact environment names the activation endpoint must return, no more or fewer.

***

### RunProtectedCandidateGraphOptions

**`Experimental`**

#### Extends

- `Pick`\<[`SuperviseGraphPursuitOptions`](durable.md#supervisegraphpursuitoptions), `"runDir"` \| `"signal"` \| `"registry"` \| `"analysts"` \| `"hooks"` \| `"checkArtifacts"` \| `"decideGate"` \| `"resolveSupervisorTools"` \| `"recoverExecutor"`\>

#### Properties

##### checkProcess

> `readonly` **checkProcess**: [`GraphCheckProcess`](https://github.com/tangle-network/agent-runtime/blob/main/src/runtime/supervise/stored-graph-check.ts)

**`Experimental`**

These trusted evaluator ports run authored work inside the task's admitted isolation.

##### makeLeafAgent

> `readonly` **makeLeafAgent**: [`MakeWorkerAgent`](runtime.md#makeworkeragent)

**`Experimental`**

##### runDir

> `readonly` **runDir**: `string`

**`Experimental`**

The directory this execution owns: journal, blobs, observer journal, lock and terminal
 records. Re-running the same `runDir` and `runId` resumes an unsettled graph; a settled
 graph requires an explicit `reopen`.

###### Inherited from

[`SuperviseGraphPursuitOptions`](durable.md#supervisegraphpursuitoptions).[`runDir`](durable.md#rundir-5)

##### hooks?

> `readonly` `optional` **hooks?**: [`RuntimeHooks`](index.md#runtimehooks)

**`Experimental`**

Caller-side runtime hooks (telemetry, policy, product extensions). Composed AFTER the
 graph's own spawn-binding hook on the SAME event stream — the graph never swallows the
 seam supervise() exposes.

###### Inherited from

[`SuperviseGraphPursuitOptions`](durable.md#supervisegraphpursuitoptions).[`hooks`](durable.md#hooks-4)

##### analysts?

> `readonly` `optional` **analysts?**: [`AnalystRegistry`](runtime.md#analystregistry)

**`Experimental`**

The analyst lens registry `analyzes` edges resolve against. ENVIRONMENT — needed only for
 lens analysts; an analyzes edge naming a graph NODE as its analyst needs no registry.

###### Inherited from

[`SuperviseGraphPursuitOptions`](durable.md#supervisegraphpursuitoptions).[`analysts`](durable.md#analysts-1)

##### decideGate?

> `readonly` `optional` **decideGate?**: (`request`, `signal`) => `Promise`\<[`GateDecision`](runtime.md#gatedecision) \| `undefined`\>

**`Experimental`**

Answers a flow gate while the process holds the run; the wait counts against its deadline.
 ENVIRONMENT, like `analysts`. With `runDir`, any process may answer first through
 `answerGate`; a gate with a `default` answers itself when that is due. Called for one gate at a
 time, so two open gates never prompt together; `signal` aborts once this answer is no longer
 wanted. A callback that only tells a person returns undefined, which leaves the answer to the
 other channels.

###### Parameters

###### request

[`GateRequest`](runtime.md#gaterequest)

###### signal

`AbortSignal`

###### Returns

`Promise`\<[`GateDecision`](runtime.md#gatedecision) \| `undefined`\>

###### Inherited from

`Pick.decideGate`

##### registry?

> `readonly` `optional` **registry?**: [`PromptRegistry`](runtime.md#promptregistry)

**`Experimental`**

Directive registry. Default: the seeded kernel registry (`kernelPromptRegistry()`).

 NOT `SuperviseOptions.registry`, which is the `SuperviseRegistry` name→value table for
 code-valued options. The two share a name and nothing else, and this one wins here — see
 `GRAPH_REFUSED_SUPERVISE_OPTIONS`.

###### Inherited from

[`SuperviseGraphPursuitOptions`](durable.md#supervisegraphpursuitoptions).[`registry`](durable.md#registry-1)

##### checkArtifacts?

> `readonly` `optional` **checkArtifacts?**: [`AgentCandidateOutputArtifactPort`](#agentcandidateoutputartifactport)

**`Experimental`**

Trusted readable artifact store for declared check outputs, retained before box cleanup.

###### Inherited from

[`SuperviseGraphPursuitOptions`](durable.md#supervisegraphpursuitoptions).[`checkArtifacts`](durable.md#checkartifacts)

##### signal?

> `readonly` `optional` **signal?**: `AbortSignal`

**`Experimental`**

Caller-owned cancellation for the complete recursive run. Aborting it cascades through the
root scope and every live child, including acquisition and backend execution.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`signal`](runtime.md#signal-38)

##### recoverExecutor?

> `readonly` `optional` **recoverExecutor?**: [`ExecutorFactory`](runtime.md#executorfactory-1)\<`unknown`\>

**`Experimental`**

Reconstruct executors for interrupted children on resume, for a run that owns its worker
 factory (`makeWorkerAgent`/`makeLeafAgent`). Backend-derived recursive managers register one
 automatically; a caller-owned factory cannot be, so a leaf whose execution can RE-ATTACH
 across a process boundary (a sandbox session, a CLI bridge session — an executor that
 journals its admission through the retained seam) needs this for a resume to recover the
 in-flight child instead of refusing its key `in-doubt`. The factory receives the
 reconstructed spec and the child's journaled context, including its prior admissions.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`recoverExecutor`](runtime.md#recoverexecutor-2)

##### resolveSupervisorTools?

> `readonly` `optional` **resolveSupervisorTools?**: [`ResolveSupervisorTools`](runtime.md#resolvesupervisortools-2)

**`Experimental`**

Resolve product-owned tools from the exact trusted manager context. The same descriptors and
handlers are bound to router and external-harness managers; resolution happens once per node.
Each handler receives that manager scope's live cancellation signal in its trusted invocation
context, including recursive parent and root cascades, plus `context.verbs` — that manager's
own coordination verbs, callable in code so a product tool can COMPOSE its children (fan out,
chain, join, retry) in one tool call instead of one model turn per verb. Every verb crosses
the same authorizeSpawn / security / allowedModels gate, pool reservation, worker-slot
queue, journal, and bus the MCP verb crosses, at every depth and on both arms.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveSupervisorTools`](runtime.md#resolvesupervisortools-1)

***

### AgentCandidateArtifactPort

**`Experimental`**

Reads one content-addressed object from the closed S3/IPFS locator set.

#### Extended by

- [`AgentCandidateOutputArtifactPort`](#agentcandidateoutputartifactport)

#### Methods

##### read()

> **read**(`ref`): `Promise`\<`Uint8Array`\<`ArrayBufferLike`\>\>

**`Experimental`**

###### Parameters

###### ref

`AgentCandidateArtifactRef`

###### Returns

`Promise`\<`Uint8Array`\<`ArrayBufferLike`\>\>

##### readStream()?

> `optional` **readStream**(`ref`, `options?`): `AsyncIterable`\<`Uint8Array`\<`ArrayBufferLike`\>\>

**`Experimental`**

Stream an artifact without materializing its complete contents.

###### Parameters

###### ref

`AgentCandidateArtifactRef`

###### options?

###### signal?

`AbortSignal`

###### Returns

`AsyncIterable`\<`Uint8Array`\<`ArrayBufferLike`\>\>

##### locate()?

> `optional` **locate**(`object`, `options?`): `Promise`\<`AgentCandidateArtifactRef` \| `undefined`\>

**`Experimental`**

The stored object with exactly this digest and length, or undefined when the store holds
none. It finds an object by its content alone, so a workspace stored one object per file can
skip every file the store already holds, and be read back from its manifest.

###### Parameters

###### object

`Pick`\<`AgentCandidateArtifactRef`, `"sha256"` \| `"byteLength"`\>

###### options?

###### signal?

`AbortSignal`

###### Returns

`Promise`\<`AgentCandidateArtifactRef` \| `undefined`\>

***

### AgentCandidateOutputArtifactPort

**`Experimental`**

Durable content-addressed evidence store controlled only by the evaluator.

#### Extends

- [`AgentCandidateArtifactPort`](#agentcandidateartifactport)

#### Extended by

- [`PrivateCasArtifactPort`](runtime.md#privatecasartifactport)

#### Methods

##### read()

> **read**(`ref`): `Promise`\<`Uint8Array`\<`ArrayBufferLike`\>\>

**`Experimental`**

###### Parameters

###### ref

`AgentCandidateArtifactRef`

###### Returns

`Promise`\<`Uint8Array`\<`ArrayBufferLike`\>\>

###### Inherited from

[`AgentCandidateArtifactPort`](#agentcandidateartifactport).[`read`](#read)

##### readStream()?

> `optional` **readStream**(`ref`, `options?`): `AsyncIterable`\<`Uint8Array`\<`ArrayBufferLike`\>\>

**`Experimental`**

Stream an artifact without materializing its complete contents.

###### Parameters

###### ref

`AgentCandidateArtifactRef`

###### options?

###### signal?

`AbortSignal`

###### Returns

`AsyncIterable`\<`Uint8Array`\<`ArrayBufferLike`\>\>

###### Inherited from

[`AgentCandidateArtifactPort`](#agentcandidateartifactport).[`readStream`](#readstream)

##### locate()?

> `optional` **locate**(`object`, `options?`): `Promise`\<`AgentCandidateArtifactRef` \| `undefined`\>

**`Experimental`**

The stored object with exactly this digest and length, or undefined when the store holds
none. It finds an object by its content alone, so a workspace stored one object per file can
skip every file the store already holds, and be read back from its manifest.

###### Parameters

###### object

`Pick`\<`AgentCandidateArtifactRef`, `"sha256"` \| `"byteLength"`\>

###### options?

###### signal?

`AbortSignal`

###### Returns

`Promise`\<`AgentCandidateArtifactRef` \| `undefined`\>

###### Inherited from

[`AgentCandidateArtifactPort`](#agentcandidateartifactport).[`locate`](#locate)

##### putStream()?

> `optional` **putStream**(`input`): `Promise`\<`AgentCandidateArtifactRef`\>

**`Experimental`**

Consume all chunks before publishing; preserve put's identity and cancellation guarantees.

###### Parameters

###### input

###### executionId

`string`

###### purpose

[`AgentCandidateOutputPurpose`](#agentcandidateoutputpurpose)

###### chunks

`AsyncIterable`\<`Uint8Array`\<`ArrayBufferLike`\>\>

###### signal?

`AbortSignal`

###### Returns

`Promise`\<`AgentCandidateArtifactRef`\>

##### put()

> **put**(`input`): `Promise`\<`AgentCandidateArtifactRef`\>

**`Experimental`**

Must be idempotent for identical bytes and return only a durable S3/IPFS locator.

###### Parameters

###### input

###### executionId

`string`

###### purpose

[`AgentCandidateOutputPurpose`](#agentcandidateoutputpurpose)

###### bytes

`Uint8Array`

###### signal?

`AbortSignal`

Abort must prevent durable publication when it happens before resolution.

###### Returns

`Promise`\<`AgentCandidateArtifactRef`\>

***

### AgentCandidateRepositoryPort

**`Experimental`**

Resolves a declared GitHub repository to an already-present local Git object store.

#### Methods

##### resolve()

> **resolve**(`repository`): `Promise`\<`string`\>

**`Experimental`**

###### Parameters

###### repository

`AgentCandidateGitHubRepository`

###### Returns

`Promise`\<`string`\>

***

### AgentCandidateVerificationPorts

**`Experimental`**

#### Extended by

- [`AgentCandidateExecutionPorts`](#agentcandidateexecutionports)

#### Properties

##### artifacts

> **artifacts**: [`AgentCandidateArtifactPort`](#agentcandidateartifactport)

**`Experimental`**

##### repositories

> **repositories**: [`AgentCandidateRepositoryPort`](#agentcandidaterepositoryport)

**`Experimental`**

***

### AgentCandidateWorkspacePort

**`Experimental`**

Materializes an already-verified workspace archive.

The runtime independently scans every resulting byte, mode, and path against
the signed manifest after this returns. Implementations may therefore unpack
any archive encoding, or no-op when the exact workspace is already present.

#### Methods

##### materialize()

> **materialize**(`input`): `Promise`\<`void`\>

**`Experimental`**

###### Parameters

###### input

###### role

`"knowledge"` \| `"task"` \| `"memory"` \| `"candidate"`

###### snapshot

`AgentCandidateWorkspaceSnapshotEvidence`

###### archive

`Uint8Array`

###### destination

`string`

###### signal?

`AbortSignal`

###### Returns

`Promise`\<`void`\>

***

### ResolvedAgentCandidateContainer

**`Experimental`**

#### Properties

##### source

> **source**: `"pinned-container"` \| `"evaluator-task-container"`

**`Experimental`**

##### image

> **image**: `string`

**`Experimental`**

##### indexDigest

> **indexDigest**: `` `sha256:${string}` ``

**`Experimental`**

##### manifestDigest

> **manifestDigest**: `` `sha256:${string}` ``

**`Experimental`**

##### platform

> **platform**: `AgentCandidateOciPlatform`

**`Experimental`**

***

### AgentCandidateContainerPort

**`Experimental`**

#### Methods

##### resolve()

> **resolve**(`input`): `Promise`\<[`ResolvedAgentCandidateContainer`](#resolvedagentcandidatecontainer)\>

**`Experimental`**

###### Parameters

###### input

###### candidate

`AgentCandidateContainer` \| `undefined`

###### evaluatorTaskContainer

[`ResolvedAgentCandidateContainer`](#resolvedagentcandidatecontainer) \| `undefined`

###### Returns

`Promise`\<[`ResolvedAgentCandidateContainer`](#resolvedagentcandidatecontainer)\>

***

### AgentCandidateModelPort

**`Experimental`**

#### Methods

##### resolve()

> **resolve**(`input`): `Promise`\<`AgentCandidateResolvedModel`\>

**`Experimental`**

###### Parameters

###### input

###### requested

`string`

###### harness

`"opencode"` \| `"claude-code"` \| `"kimi-code"` \| `"codex"` \| `"amp"` \| `"factory-droids"` \| `"pi"` \| `"prime"` \| `"hermes"` \| `"openclaw"` \| `"nanoclaw"` \| `"nanocode"` \| `"exo"` \| `"acp"` \| `"cursor"` \| `"grok"` \| `"cli-base"` \| `"gemini"` \| `"github-copilot"` \| `"qwen-code"` \| `"deepseek-harness"` \| `"goose"` \| `"antigravity"` \| `"bionic"`

###### reasoningEffort

`"medium"` \| `"none"` \| `"minimal"` \| `"low"` \| `"high"` \| `"xhigh"` \| `"ultracode"` \| `undefined`

###### Returns

`Promise`\<`AgentCandidateResolvedModel`\>

##### reserveGrant()

> **reserveGrant**(`input`): `Promise`\<[`AgentCandidateProtectedModelReservation`](#agentcandidateprotectedmodelreservation)\>

**`Experimental`**

Reserve a stable access identity without creating a live credential.
The reservation is scoped to `preparationId` and must automatically expire
at `expiresAtMs`, even if this call returns ambiguously to the runtime.

###### Parameters

###### input

###### executionId

`string`

###### preparationId

`string`

###### expiresAtMs

`number`

###### attempt

`AgentCandidateAttemptPolicy`

###### bundleDigest

`` `sha256:${string}` ``

###### resolved

`AgentCandidateResolvedModel`

###### limits

[`AgentCandidateModelLimits`](#agentcandidatemodellimits)

###### Returns

`Promise`\<[`AgentCandidateProtectedModelReservation`](#agentcandidateprotectedmodelreservation)\>

##### activateGrant()

> **activateGrant**(`input`): `Promise`\<[`AgentCandidateProtectedModelActivation`](#agentcandidateprotectedmodelactivation)\>

**`Experimental`**

Create the live scoped credential only after the execution attempt is durably claimed.

###### Parameters

###### input

###### executionId

`string`

###### preparationId

`string`

###### grantDigest

`` `sha256:${string}` ``

###### resolved

`AgentCandidateResolvedModel`

###### deadlineAtMs

`number`

###### Returns

`Promise`\<[`AgentCandidateProtectedModelActivation`](#agentcandidateprotectedmodelactivation)\>

##### settleGrant()

> **settleGrant**(`input`): `Promise`\<[`AgentCandidateProtectedModelSettlement`](#agentcandidateprotectedmodelsettlement)\>

**`Experimental`**

Atomically revoke the grant, drain in-flight calls, and return its immutable final ledger.
This operation must be idempotent for the exact preparation and must also
settle a reservation that was never activated. It must never affect a
different preparation, even when both reservations report the same digest.

###### Parameters

###### input

###### executionId

`string`

###### preparationId

`string`

###### grantDigest

`` `sha256:${string}` ``

###### resolved

`AgentCandidateResolvedModel`

###### reason

`"completed"` \| `"failed"` \| `"timeout"` \| `"replayed"` \| `"preparation-failed"` \| `"abandoned"`

###### Returns

`Promise`\<[`AgentCandidateProtectedModelSettlement`](#agentcandidateprotectedmodelsettlement)\>

***

### AgentCandidateProtectedModelReservation

**`Experimental`**

#### Properties

##### preparationId

> **preparationId**: `string`

**`Experimental`**

##### digest

> **digest**: `` `sha256:${string}` ``

**`Experimental`**

##### expiresAtMs

> **expiresAtMs**: `number`

**`Experimental`**

Evaluator service must expire and revoke this reservation at this epoch millisecond.

##### enforcedLimits

> **enforcedLimits**: [`AgentCandidateModelLimits`](#agentcandidatemodellimits)

**`Experimental`**

The gateway must stop calls before any declared model limit is exceeded.

##### network

> **network**: `AgentCandidateModelAccessNetwork`

**`Experimental`**

Exact public endpoint exception; every other candidate destination stays blocked.

***

### AgentCandidateProtectedModelActivation

**`Experimental`**

#### Properties

##### env

> **env**: `Readonly`\<`Record`\<`string`, `string`\>\>

**`Experimental`**

Injected only into the trusted executor after all pre-launch checks pass.

***

### AgentCandidateProtectedModelSettlement

**`Experimental`**

#### Properties

##### preparationId

> **preparationId**: `string`

**`Experimental`**

##### grantDigest

> **grantDigest**: `` `sha256:${string}` ``

**`Experimental`**

##### closed

> **closed**: `true`

**`Experimental`**

##### usageWithinLimits

> **usageWithinLimits**: `boolean`

**`Experimental`**

Router's terminal integrity result. False must never become a receipt.

##### calls

> **calls**: readonly [`AgentCandidateProtectedModelSettlementCall`](#agentcandidateprotectedmodelsettlementcall)[]

**`Experimental`**

***

### AgentCandidateMemoryResetResult

**`Experimental`**

#### Properties

##### preparationId

> **preparationId**: `string`

**`Experimental`**

##### accessDigest

> **accessDigest**: `` `sha256:${string}` ``

**`Experimental`**

##### expiresAtMs

> **expiresAtMs**: `number`

**`Experimental`**

##### evidence

> **evidence**: `AgentCandidateCapturedArtifact`

**`Experimental`**

##### emptyStateDigest

> **emptyStateDigest**: `` `sha256:${string}` ``

**`Experimental`**

##### beforeState

> **beforeState**: `AgentCandidateWorkspaceSnapshotEvidence`

**`Experimental`**

***

### AgentCandidateMemoryPort

**`Experimental`**

#### Methods

##### reset()

> **reset**(`input`): `Promise`\<[`AgentCandidateMemoryResetResult`](#agentcandidatememoryresetresult)\>

**`Experimental`**

Reset and reserve exact task memory without returning live access.
The service must scope the reservation to `preparationId`, automatically
revoke it at `expiresAtMs`, and never reuse it for another preparation.

###### Parameters

###### input

###### executionId

`string`

###### preparationId

`string`

###### expiresAtMs

`number`

###### effectiveNamespace

`string`

###### seed?

`Uint8Array`\<`ArrayBufferLike`\>

###### seedDigest?

`` `sha256:${string}` ``

###### Returns

`Promise`\<[`AgentCandidateMemoryResetResult`](#agentcandidatememoryresetresult)\>

##### activate()

> **activate**(`input`): `Promise`\<\{ `env`: `Readonly`\<`Record`\<`string`, `string`\>\>; \}\>

**`Experimental`**

Create live scoped access only after the execution attempt is durably claimed.
Activation must match the exact preparation/access pair and may not extend expiry.

###### Parameters

###### input

###### executionId

`string`

###### preparationId

`string`

###### accessDigest

`` `sha256:${string}` ``

###### effectiveNamespace

`string`

###### deadlineAtMs

`number`

###### Returns

`Promise`\<\{ `env`: `Readonly`\<`Record`\<`string`, `string`\>\>; \}\>

##### close()

> **close**(`input`): `Promise`\<\{ `closed`: `true`; \}\>

**`Experimental`**

Revoke evaluator-owned access after process death or a failed preparation.
Must be idempotent and concurrency-safe for the exact preparation/access
pair and must never close a different preparation.

###### Parameters

###### input

###### executionId

`string`

###### preparationId

`string`

###### accessDigest

`` `sha256:${string}` ``

###### effectiveNamespace

`string`

###### reason

`"completed"` \| `"failed"` \| `"timeout"` \| `"replayed"` \| `"preparation-failed"` \| `"abandoned"`

###### Returns

`Promise`\<\{ `closed`: `true`; \}\>

***

### AgentCandidateExecutionPorts

**`Experimental`**

#### Extends

- [`AgentCandidateVerificationPorts`](#agentcandidateverificationports)

#### Properties

##### artifacts

> **artifacts**: [`AgentCandidateArtifactPort`](#agentcandidateartifactport)

**`Experimental`**

###### Inherited from

[`AgentCandidateVerificationPorts`](#agentcandidateverificationports).[`artifacts`](#artifacts)

##### repositories

> **repositories**: [`AgentCandidateRepositoryPort`](#agentcandidaterepositoryport)

**`Experimental`**

###### Inherited from

[`AgentCandidateVerificationPorts`](#agentcandidateverificationports).[`repositories`](#repositories)

##### workspaces

> **workspaces**: [`AgentCandidateWorkspacePort`](#agentcandidateworkspaceport)

**`Experimental`**

##### containers

> **containers**: [`AgentCandidateContainerPort`](#agentcandidatecontainerport)

**`Experimental`**

##### models

> **models**: [`AgentCandidateModelPort`](#agentcandidatemodelport)

**`Experimental`**

##### memory

> **memory**: [`AgentCandidateMemoryPort`](#agentcandidatememoryport)

**`Experimental`**

***

### AgentCandidateTaskExecution

**`Experimental`**

Runtime placement for one exact evaluator-admitted cell.

#### Type Parameters

##### Format

`Format` *extends* [`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat) = `"experiment"`

#### Properties

##### executionId

> **executionId**: `string`

**`Experimental`**

##### runCell

> **runCell**: [`AgentCandidateExecutionDocuments`](#agentcandidateexecutiondocuments)\[`Format`\]\[`"cell"`\]

**`Experimental`**

##### benchmarkSuite

> **benchmarkSuite**: `AgentCandidateBenchmarkSuite`

**`Experimental`**

##### task

> **task**: `AgentCandidateBenchmarkTask`

**`Experimental`**

##### executionRoots

> **executionRoots**: [`AgentCandidateExecutionRoots`](#agentcandidateexecutionroots)

**`Experimental`**

Absolute paths inside the evaluator-owned execution environment.

##### stagingRoots

> **stagingRoots**: `object`

**`Experimental`**

Host-side staging roots. These are verified but never signed as container paths.

###### taskRoot

> **taskRoot**: `string`

###### candidateRoot?

> `optional` **candidateRoot?**: `string`

###### profileRoot

> **profileRoot**: `string`

***

### VerifiedAgentCandidate

**`Experimental`**

#### Properties

##### bundle

> `readonly` **bundle**: `AgentCandidateBundle`

**`Experimental`**

##### materializedTree?

> `readonly` `optional` **materializedTree?**: `string`

**`Experimental`**

##### \[verifiedCandidateBrand\]

> `readonly` **\[verifiedCandidateBrand\]**: `true`

**`Experimental`**

***

### CanonicalCandidateDocument

**`Experimental`**

#### Type Parameters

##### T

`T`

#### Properties

##### value

> `readonly` **value**: `T`

**`Experimental`**

##### bytes

> `readonly` **bytes**: `Uint8Array`

**`Experimental`**

Canonical UTF-8 bytes of `value` with its top-level digest omitted.

##### digest

> `readonly` **digest**: `` `sha256:${string}` ``

**`Experimental`**

***

### PreparedAgentCandidateLaunch

**`Experimental`**

#### Properties

##### executable

> **executable**: `string`

**`Experimental`**

##### args

> **args**: readonly `string`[]

**`Experimental`**

Complete fixed argv, including profile materializer flags but excluding task delivery.

##### env

> **env**: `Readonly`\<`Record`\<`string`, `string`\>\>

**`Experimental`**

##### flags

> **flags**: readonly `string`[]

**`Experimental`**

Informational subset already present at the tail of `args`; executors must not append twice.

##### cwd

> **cwd**: `string`

**`Experimental`**

***

### PreparedAgentCandidateInstruction

**`Experimental`**

#### Properties

##### bytes

> **bytes**: `Uint8Array`

**`Experimental`**

##### delivery

> **delivery**: `AgentCandidateInstructionDelivery`

**`Experimental`**

***

### PreparedAgentCandidateKnowledge

**`Experimental`**

Exact file-backed knowledge admitted by the candidate bundle.

#### Properties

##### candidate

> `readonly` **candidate**: `AgentCandidateKnowledgeRef`

**`Experimental`**

##### stateScope?

> `readonly` `optional` **stateScope?**: `Readonly`\<`AgentCandidateKnowledgeStateScope`\>

**`Experimental`**

##### snapshot

> `readonly` **snapshot**: `AgentCandidateWorkspaceSnapshotEvidence`

**`Experimental`**

##### files

> `readonly` **files**: readonly [`AgentCandidateExecutorWorkspaceFile`](#agentcandidateexecutorworkspacefile)[]

**`Experimental`**

##### retrievalConfig?

> `readonly` `optional` **retrievalConfig?**: `Uint8Array`\<`ArrayBufferLike`\>

**`Experimental`**

***

### PreparedAgentCandidateTrace

**`Experimental`**

#### Properties

##### runId

> **runId**: `string`

**`Experimental`**

##### tags

> **tags**: `Readonly`\<`Record`\<`string`, `string`\>\>

**`Experimental`**

##### env

> **env**: `Readonly`\<`Record`\<`string`, `string`\>\>

**`Experimental`**

***

### PreparedAgentCandidateExecution

**`Experimental`**

#### Type Parameters

##### Format

`Format` *extends* [`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat) = `"experiment"`

#### Properties

##### bundle

> `readonly` **bundle**: `AgentCandidateBundle`

**`Experimental`**

##### benchmark

> `readonly` **benchmark**: `object`

**`Experimental`**

###### suite

> `readonly` **suite**: `AgentCandidateBenchmarkSuite`

###### task

> `readonly` **task**: `AgentCandidateBenchmarkTask`

##### executionId

> `readonly` **executionId**: `string`

**`Experimental`**

##### roots

> `readonly` **roots**: `object`

**`Experimental`**

###### execution

> **execution**: [`AgentCandidateExecutionRoots`](#agentcandidateexecutionroots)

###### staging

> **staging**: `object`

###### staging.taskRoot

> **taskRoot**: `string`

###### staging.candidateRoot?

> `optional` **candidateRoot?**: `string`

###### staging.profileRoot

> **profileRoot**: `string`

##### profilePlan

> `readonly` **profilePlan**: `object`

**`Experimental`**

###### value

> **value**: `AgentCandidateProfilePlanEvidence`

###### bytes

> **bytes**: `Uint8Array`

###### written

> **written**: readonly `string`[]

##### profileActivation

> `readonly` **profileActivation**: `AgentCandidateProfileActivation`

**`Experimental`**

##### executionPlan

> `readonly` **executionPlan**: `object`

**`Experimental`**

###### value

> **value**: [`AgentCandidateExecutionDocuments`](#agentcandidateexecutiondocuments)\[`Format`\]\[`"plan"`\]

###### bytes

> **bytes**: `Uint8Array`

##### materializationReceipt

> `readonly` **materializationReceipt**: [`CanonicalCandidateDocument`](#canonicalcandidatedocument)\<[`AgentCandidateExecutionDocuments`](#agentcandidateexecutiondocuments)\[`Format`\]\[`"materialization"`\]\>

**`Experimental`**

##### launch

> `readonly` **launch**: [`PreparedAgentCandidateLaunch`](#preparedagentcandidatelaunch)

**`Experimental`**

##### instruction

> `readonly` **instruction**: [`PreparedAgentCandidateInstruction`](#preparedagentcandidateinstruction)

**`Experimental`**

##### resolvedModel

> `readonly` **resolvedModel**: `AgentCandidateResolvedModel`

**`Experimental`**

##### knowledge?

> `readonly` `optional` **knowledge?**: [`PreparedAgentCandidateKnowledge`](#preparedagentcandidateknowledge)

**`Experimental`**

##### trace

> `readonly` **trace**: [`PreparedAgentCandidateTrace`](#preparedagentcandidatetrace)

**`Experimental`**

##### memory

> `readonly` **memory**: `AgentCandidateEffectiveMemory`

**`Experimental`**

##### \[preparedCandidateBrand\]

> `readonly` **\[preparedCandidateBrand\]**: `true`

**`Experimental`**

***

### AgentCandidateProtectedRunCapture

**`Experimental`**

#### Properties

##### executionId

> **executionId**: `string`

**`Experimental`**

##### termination

> **termination**: `AgentCandidateTermination`

**`Experimental`**

***

### AgentCandidateExecutorMemoryCapture

**`Experimental`**

Raw isolated-memory capture made only after access has been revoked.

#### Properties

##### afterState

> `readonly` **afterState**: `AgentCandidateWorkspaceManifestMaterial`

**`Experimental`**

##### archive

> `readonly` **archive**: `Uint8Array`

**`Experimental`**

***

### AgentCandidateExecutorFinalCapture

**`Experimental`**

Replayable evaluator result captured only after process death and trace drain.

#### Properties

##### taskOutcome?

> `readonly` `optional` **taskOutcome?**: [`AgentCandidateExecutorTaskOutcomeCapture`](#agentcandidateexecutortaskoutcomecapture)

**`Experimental`**

##### graphExecution?

> `readonly` `optional` **graphExecution?**: `object`

**`Experimental`**

Evaluator-owned graph evidence captured independently of candidate output.

###### runId

> `readonly` **runId**: `string`

###### graphDigest

> `readonly` **graphDigest**: `` `sha256:${string}` ``

###### invocationDigest

> `readonly` **invocationDigest**: `` `sha256:${string}` ``

###### taskArtifactDigest

> `readonly` **taskArtifactDigest**: `` `sha256:${string}` ``

Exact binary patch or output captured after graph and child processes stopped.

###### record

> `readonly` **record**: `Uint8Array`

Exact UTF-8 graph registry run record from the evaluator's protected run directory.

##### memoryAfter?

> `readonly` `optional` **memoryAfter?**: [`AgentCandidateExecutorMemoryCapture`](#agentcandidateexecutormemorycapture)

**`Experimental`**

Required only when the prepared candidate uses isolated task memory.

##### evidence?

> `readonly` `optional` **evidence?**: `Uint8Array`\<`ArrayBufferLike`\>

**`Experimental`**

Executor-native bytes preserved when a fresh worker cannot reconstruct a verified outcome.

***

### AgentCandidateBenchmarkGraderPort

**`Experimental`**

Evaluator-owned executable grader, pinned by immutable implementation bytes.

`run` is an isolation boundary, not an arbitrary scoring callback. The
implementation admitted to that boundary is supplied by the runtime after
artifact verification. Implementations must derive every returned binding
digest from the bytes and task outcome they actually admitted, rather than
copying an expected digest from ambient configuration.

#### Properties

##### name

> `readonly` **name**: `string`

**`Experimental`**

##### version

> `readonly` **version**: `string`

**`Experimental`**

##### artifact

> `readonly` **artifact**: `AgentCandidateArtifactRef`

**`Experimental`**

#### Methods

##### run()

> **run**(`input`): `Promise`\<\{ `evaluation`: `BenchmarkEvaluation`; `evidence`: `Uint8Array`; `binding`: \{ `implementationDigest`: `` `sha256:${string}` ``; `taskOutcomeDigest`: `` `sha256:${string}` ``; `outputDigest`: `` `sha256:${string}` ``; \}; \}\>

**`Experimental`**

###### Parameters

###### input

###### executionId

`string`

###### termination

`AgentCandidateTermination`

###### outcome

[`VerifiedAgentCandidateTaskOutcome`](#verifiedagentcandidatetaskoutcome)

###### implementation

\{ `byteLength`: `number`; `bytes`: `Uint8Array`; \}

Exact verified artifact bytes. Each read returns a detached copy.

###### implementation.byteLength

`number`

###### implementation.bytes

`Uint8Array`

###### signal

`AbortSignal`

Frozen result deadline; runners must stop work and side effects when aborted.

###### Returns

`Promise`\<\{ `evaluation`: `BenchmarkEvaluation`; `evidence`: `Uint8Array`; `binding`: \{ `implementationDigest`: `` `sha256:${string}` ``; `taskOutcomeDigest`: `` `sha256:${string}` ``; `outputDigest`: `` `sha256:${string}` ``; \}; \}\>

***

### AgentCandidateExecutorRequest

**`Experimental`**

One detached request passed to the trusted environment-specific executor.

#### Type Parameters

##### Format

`Format` *extends* [`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat) = `"experiment"`

#### Properties

##### executionId

> `readonly` **executionId**: `string`

**`Experimental`**

##### benchmark

> `readonly` **benchmark**: `object`

**`Experimental`**

###### suite

> `readonly` **suite**: `AgentCandidateBenchmarkSuite`

###### task

> `readonly` **task**: `AgentCandidateBenchmarkTask`

##### inputs

> `readonly` **inputs**: `object`

**`Experimental`**

Immutable bytes from which the executor creates fresh isolated workspaces.

###### task

> `readonly` **task**: [`AgentCandidateExecutorWorkspaceInput`](#agentcandidateexecutorworkspaceinput)

###### candidate?

> `readonly` `optional` **candidate?**: [`AgentCandidateExecutorWorkspaceInput`](#agentcandidateexecutorworkspaceinput)

###### profile

> `readonly` **profile**: `object`

###### profile.files

> `readonly` **files**: readonly [`AgentCandidateExecutorProfileFile`](#agentcandidateexecutorprofilefile)[]

##### roots

> `readonly` **roots**: [`AgentCandidateExecutionRoots`](#agentcandidateexecutionroots)

**`Experimental`**

##### profilePlan

> `readonly` **profilePlan**: `object`

**`Experimental`**

###### value

> **value**: `AgentCandidateProfilePlanEvidence`

###### bytes

> **bytes**: `Uint8Array`

###### written

> **written**: readonly `string`[]

##### profileActivation

> `readonly` **profileActivation**: `AgentCandidateProfileActivation`

**`Experimental`**

##### executionPlan

> `readonly` **executionPlan**: `object`

**`Experimental`**

###### value

> **value**: [`AgentCandidateExecutionDocuments`](#agentcandidateexecutiondocuments)\[`Format`\]\[`"plan"`\]

###### bytes

> **bytes**: `Uint8Array`

##### graphInvocation?

> `readonly` `optional` **graphInvocation?**: `Uint8Array`\<`ArrayBufferLike`\>

**`Experimental`**

Exact canonical bytes of the graph invocation named by the signed plan.

##### materializationReceipt

> `readonly` **materializationReceipt**: [`CanonicalCandidateDocument`](#canonicalcandidatedocument)\<[`AgentCandidateExecutionDocuments`](#agentcandidateexecutiondocuments)\[`Format`\]\[`"materialization"`\]\>

**`Experimental`**

##### launch

> `readonly` **launch**: [`PreparedAgentCandidateLaunch`](#preparedagentcandidatelaunch)

**`Experimental`**

##### instruction

> `readonly` **instruction**: [`PreparedAgentCandidateInstruction`](#preparedagentcandidateinstruction)

**`Experimental`**

##### resolvedModel

> `readonly` **resolvedModel**: `AgentCandidateResolvedModel`

**`Experimental`**

##### hardLimits

> `readonly` **hardLimits**: `Pick`\<`AgentCandidateExecutionLimits`, `"timeoutMs"`\>

**`Experimental`**

Mechanically enforced by the runtime plus executor process-death acknowledgement.

##### observedLimits

> `readonly` **observedLimits**: `Pick`\<`AgentCandidateExecutionLimits`, `"maxSteps"`\>

**`Experimental`**

Validity bound checked against protected traces; generic black-box executors cannot preempt it.

##### knowledge?

> `readonly` `optional` **knowledge?**: [`PreparedAgentCandidateKnowledge`](#preparedagentcandidateknowledge)

**`Experimental`**

##### trace

> `readonly` **trace**: [`PreparedAgentCandidateTrace`](#preparedagentcandidatetrace)

**`Experimental`**

##### memory

> `readonly` **memory**: `AgentCandidateEffectiveMemory`

**`Experimental`**

***

### AgentCandidateExecutorPort

**`Experimental`**

Executes one prepared request inside an evaluator-owned isolation boundary.

`request.launch.env` is the complete allowlisted environment, including
protected model, memory, and trace bindings. Implementations must not merge
ambient host variables into it. The returned capture deliberately contains
no candidate-authored usage or score fields.

#### Type Parameters

##### Format

`Format` *extends* [`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat) = `"experiment"`

#### Properties

##### graphDispatch?

> `readonly` `optional` **graphDispatch?**: `true`

**`Experimental`**

This adapter dispatches the exact sealed graph invocation instead of the process launch.

#### Methods

##### execute()

> **execute**(`request`, `context`): `Promise`\<[`AgentCandidateProtectedRunCapture`](#agentcandidateprotectedruncapture)\>

**`Experimental`**

###### Parameters

###### request

[`AgentCandidateExecutorRequest`](#agentcandidateexecutorrequest)\<`Format`\>

###### context

###### traceStore

`TraceStore`

###### signal

`AbortSignal`

Aborted by the runtime at the exact frozen wall-time deadline.

###### deadlineAtMs

`number`

Absolute epoch-millisecond deadline owned by the runtime.

###### Returns

`Promise`\<[`AgentCandidateProtectedRunCapture`](#agentcandidateprotectedruncapture)\>

##### stop()

> **stop**(`request`, `context`): `Promise`\<\{ `stopped`: `true`; \}\>

**`Experimental`**

Kill the exact process/container and drain trace writes. Must be idempotent.

###### Parameters

###### request

[`AgentCandidateExecutorStopRequest`](#agentcandidateexecutorstoprequest)

###### context

###### traceStore

`TraceStore`

###### reason

`"completed"` \| `"failed"` \| `"timeout"`

###### signal

`AbortSignal`

Aborted at the frozen execution deadline or evaluator cleanup deadline.

###### deadlineAtMs

`number`

Absolute execution deadline; a later stop acknowledgement cannot produce success.

###### Returns

`Promise`\<\{ `stopped`: `true`; \}\>

##### capture()

> **capture**(`request`, `context`): `Promise`\<[`AgentCandidateExecutorFinalCapture`](#agentcandidateexecutorfinalcapture)\>

**`Experimental`**

Capture immutable final evidence after stop. Must be replayable by a fresh worker.

###### Parameters

###### request

[`AgentCandidateExecutorStopRequest`](#agentcandidateexecutorstoprequest)

###### context

###### traceStore

`TraceStore`

###### signal

`AbortSignal`

Aborted at the frozen execution deadline or evaluator cleanup deadline.

###### Returns

`Promise`\<[`AgentCandidateExecutorFinalCapture`](#agentcandidateexecutorfinalcapture)\>

##### dispose()?

> `optional` **dispose**(`request`, `context`): `Promise`\<\{ `disposed`: `true`; \}\>

**`Experimental`**

Remove evaluator-owned execution resources after final capture. Must be idempotent.

###### Parameters

###### request

[`AgentCandidateExecutorStopRequest`](#agentcandidateexecutorstoprequest)

###### context

###### signal

`AbortSignal`

###### Returns

`Promise`\<\{ `disposed`: `true`; \}\>

***

### AgentCandidateExecutorStopRequest

**`Experimental`**

Opaque process identity used for termination without re-exposing launch credentials.

#### Properties

##### executionId

> `readonly` **executionId**: `string`

**`Experimental`**

##### executionPlanDigest

> `readonly` **executionPlanDigest**: `` `sha256:${string}` ``

**`Experimental`**

***

### AgentCandidateExecutorWorkspaceInput

**`Experimental`**

#### Properties

##### snapshot

> `readonly` **snapshot**: `AgentCandidateWorkspaceSnapshotEvidence`

**`Experimental`**

##### files

> `readonly` **files**: readonly [`AgentCandidateExecutorWorkspaceFile`](#agentcandidateexecutorworkspacefile)[]

**`Experimental`**

***

### AgentCandidateExecutorWorkspaceFile

**`Experimental`**

#### Properties

##### path

> `readonly` **path**: `string`

**`Experimental`**

##### mode

> `readonly` **mode**: `number`

**`Experimental`**

##### bytes

> `readonly` **bytes**: `Uint8Array`

**`Experimental`**

***

### AgentCandidateExecutorProfileFile

**`Experimental`**

One exact profile file supplied to an evaluator-owned executor.

#### Properties

##### path

> `readonly` **path**: `string`

**`Experimental`**

##### mode

> `readonly` **mode**: `number`

**`Experimental`**

##### root?

> `readonly` `optional` **root?**: `"agent"`

**`Experimental`**

Omit for a workspace-root file; agent-root files use the private Pi directory.

##### bytes

> `readonly` **bytes**: `Uint8Array`

**`Experimental`**

***

### CaptureAgentCandidateWorkspaceOptions

**`Experimental`**

#### Properties

##### includeRepository?

> `optional` **includeRepository?**: `boolean`

**`Experimental`**

Include Git HEAD and the shallow boundary so the exact commit and tree can reopen.

##### repositoryContents?

> `optional` **repositoryContents?**: `"head"` \| `"working-tree"`

**`Experimental`**

`working-tree` preserves tracked and unignored untracked files and contained links, deletions, exact modes,
and the complete bounded Git index. Git-ignored files stay excluded. Requires includeRepository.
The caller must hold the workspace lease against writers; observed drift fails capture.
The manifest digest covers files, while the archive digest also binds HEAD and the index.

##### limits?

> `optional` **limits?**: `Partial`\<[`AgentCandidateWorkspaceArchiveLimits`](runtime.md#agentcandidateworkspacearchivelimits)\>

**`Experimental`**

##### artifactPersistence?

> `optional` **artifactPersistence?**: `object`

**`Experimental`**

Use the evaluator-owned artifact store when manifest or archive bytes should not be embedded.

###### executionId

> **executionId**: `string`

###### outputArtifacts

> **outputArtifacts**: [`AgentCandidateOutputArtifactPort`](#agentcandidateoutputartifactport)

###### signal?

> `optional` **signal?**: `AbortSignal`

***

### CreateAgentCandidateWorkspacePortOptions

**`Experimental`**

#### Properties

##### limits?

> `optional` **limits?**: `Partial`\<[`AgentCandidateWorkspaceArchiveLimits`](runtime.md#agentcandidateworkspacearchivelimits)\>

**`Experimental`**

***

### CapturedAgentCandidateWorkspace

**`Experimental`**

#### Properties

##### snapshot

> `readonly` **snapshot**: `AgentCandidateWorkspaceSnapshotEvidence`

**`Experimental`**

##### archive

> `readonly` **archive**: `Uint8Array`

**`Experimental`**

Caller-owned bytes accepted by createAgentCandidateWorkspacePort.

***

### CaptureAgentCandidateWorkspaceToArtifactsOptions

**`Experimental`**

#### Properties

##### limits?

> `optional` **limits?**: `Partial`\<[`AgentCandidateWorkspaceArchiveLimits`](runtime.md#agentcandidateworkspacearchivelimits)\>

**`Experimental`**

##### excludedPaths?

> `optional` **excludedPaths?**: readonly `string`[]

**`Experimental`**

Root-relative files or directories to leave out of the capture, each by its exact path. A
caller whose root holds data another capture already keeps, such as a provider's retained
native session trees, or an environment it can rebuild, such as a virtualenv, names them here
instead of storing them on every capture. The manifest then describes only what was kept.

##### artifactPersistence

> **artifactPersistence**: `object`

**`Experimental`**

###### executionId

> **executionId**: `string`

###### outputArtifacts

> **outputArtifacts**: [`AgentCandidateOutputArtifactPort`](#agentcandidateoutputartifactport)

###### signal?

> `optional` **signal?**: `AbortSignal`

***

### AgentCandidateWorkspaceTree

**`Experimental`**

A workspace stored as one content-addressed object per file plus the manifest that names them.

Its digest is the manifest's, the same identity an archived capture of the same files has. Two
trees share every file they have in common, so storing one costs only the files no earlier
capture in the store holds: on Discovery Lab run terraform-dc-tokens-20261006d, the files a
director changed between two captures one to two minutes apart were 5.5 to 8.2 MB of a
60 to 70 MB workspace.

#### Properties

##### kind

> `readonly` **kind**: `"agent-candidate-workspace-tree"`

**`Experimental`**

##### digest

> `readonly` **digest**: `` `sha256:${string}` ``

**`Experimental`**

The manifest's digest; the manifest is the object of this digest.

##### manifest

> `readonly` **manifest**: `AgentCandidateArtifactRef`

**`Experimental`**

##### files

> `readonly` **files**: `number`

**`Experimental`**

##### bytes

> `readonly` **bytes**: `number`

**`Experimental`**

The bytes of every file in the workspace.

##### storedBytes

> `readonly` **storedBytes**: `number`

**`Experimental`**

The bytes this capture added to the store; every other file was already there.

***

### AgentCandidateWorkspaceArtifactsOptions

**`Experimental`**

#### Properties

##### role

> **role**: `"knowledge"` \| `"task"` \| `"memory"` \| `"candidate"`

**`Experimental`**

##### snapshot

> **snapshot**: `AgentCandidateWorkspaceSnapshotEvidence`

**`Experimental`**

##### artifacts

> **artifacts**: [`AgentCandidateArtifactPort`](#agentcandidateartifactport)

**`Experimental`**

##### limits?

> `optional` **limits?**: `Partial`\<[`AgentCandidateWorkspaceArchiveLimits`](runtime.md#agentcandidateworkspacearchivelimits)\>

**`Experimental`**

##### signal?

> `optional` **signal?**: `AbortSignal`

**`Experimental`**

***

### MaterializeAgentWorkspaceSnapshotOptions

**`Experimental`**

#### Properties

##### snapshot

> **snapshot**: [`AgentCandidateWorkspaceSnapshotReferences`](#agentcandidateworkspacesnapshotreferences)

**`Experimental`**

##### artifacts

> **artifacts**: [`AgentCandidateArtifactPort`](#agentcandidateartifactport)

**`Experimental`**

Authorizes each immutable reference for the accepted transfer owner; must stream reads.

##### destination

> **destination**: `string`

**`Experimental`**

Absent destination inside a caller-owned private allocation scope.

##### limits?

> `optional` **limits?**: `Partial`\<[`AgentCandidateWorkspaceArchiveLimits`](runtime.md#agentcandidateworkspacearchivelimits)\>

**`Experimental`**

##### signal?

> `optional` **signal?**: `AbortSignal`

**`Experimental`**

***

### WorkspaceTreeExclusion

**`Experimental`**

One entry the walk recorded but did not describe. Reported rather than dropped: a digest that
 silently omitted an entry would be a different digest with no way to tell why.

#### Properties

##### path

> `readonly` **path**: `string`

**`Experimental`**

Tree-relative path, `/`-separated.

##### reason

> `readonly` **reason**: [`WorkspaceTreeExclusionReason`](#workspacetreeexclusionreason)

**`Experimental`**

##### target?

> `readonly` `optional` **target?**: `string`

**`Experimental`**

The link target exactly as it was written, for a symbolic-link exclusion.

***

### WorkspaceTreeDescriptor

**`Experimental`**

#### Properties

##### algorithm

> `readonly` **algorithm**: [`WorkspaceTreeAlgorithm`](#workspacetreealgorithm)

**`Experimental`**

##### digest

> `readonly` **digest**: `` `sha256:${string}` ``

**`Experimental`**

##### files

> `readonly` **files**: `number`

**`Experimental`**

##### directories

> `readonly` **directories**: `number`

**`Experimental`**

##### symlinks

> `readonly` **symlinks**: `number`

**`Experimental`**

Links kept INSIDE the tree. An excluded link is counted in `excluded`, never here.

##### bytes

> `readonly` **bytes**: `number`

**`Experimental`**

Total described regular-file bytes.

##### excluded

> `readonly` **excluded**: readonly [`WorkspaceTreeExclusion`](#workspacetreeexclusion)[]

**`Experimental`**

***

### DescribeWorkspaceTreeOptions

**`Experimental`**

#### Properties

##### algorithm?

> `readonly` `optional` **algorithm?**: [`WorkspaceTreeAlgorithm`](#workspacetreealgorithm)

**`Experimental`**

Default `'tree-v1'`.

##### onEscapingLink?

> `readonly` `optional` **onEscapingLink?**: [`WorkspaceTreeEntryPolicy`](#workspacetreeentrypolicy)

**`Experimental`**

A symbolic link that is absolute, leaves the tree lexically, resolves outside it, or does not
resolve at all. `'refuse'` (default) is correct for an input seed. `'exclude'` is correct for a
close-time walk over a tree a run wrote. The link is NEVER followed in either policy: an
escaping link must not contribute bytes from outside the tree to a content address.

##### onMissingEntry?

> `readonly` `optional` **onMissingEntry?**: [`WorkspaceTreeEntryPolicy`](#workspacetreeentrypolicy)

**`Experimental`**

An entry that vanished between the directory read that named it and the walk that reached it.
`'refuse'` (default) is correct for a settled tree; `'exclude'` is correct for a workspace a
live process still writes to.

***

### SeedWorkspaceTreeInput

**`Experimental`**

#### Properties

##### source

> `readonly` **source**: `string`

**`Experimental`**

The tree to copy FROM. Described, then copied entry by entry.

##### destination

> `readonly` **destination**: `string`

**`Experimental`**

The tree to copy INTO. Must exist, and must not lie inside `source`.

##### algorithm?

> `readonly` `optional` **algorithm?**: [`WorkspaceTreeAlgorithm`](#workspacetreealgorithm)

**`Experimental`**

Default `'tree-v1'`; decides only the digest this returns, never the bytes it writes.

## Type Aliases

### AgentCandidateProfileSource

> **AgentCandidateProfileSource** = \{ `kind`: `"profile"`; `profile`: `AgentProfile`; \} \| \{ `kind`: `"profile-diffs"`; `base`: `AgentProfile`; `diffs`: readonly `AgentProfileDiff`[]; \} \| \{ `kind`: `"candidate-profile"`; `profile`: `AgentCandidateProfile`; \}

**`Experimental`**

A complete profile that can be frozen without losing behavior.

#### Union Members

##### Type Literal

\{ `kind`: `"profile"`; `profile`: `AgentProfile`; \}

***

##### Type Literal

\{ `kind`: `"profile-diffs"`; `base`: `AgentProfile`; `diffs`: readonly `AgentProfileDiff`[]; \}

###### kind

> **kind**: `"profile-diffs"`

###### base

> **base**: `AgentProfile`

###### diffs

> **diffs**: readonly `AgentProfileDiff`[]

Applied in order before the resulting profile is frozen into the bundle.

***

##### Type Literal

\{ `kind`: `"candidate-profile"`; `profile`: `AgentCandidateProfile`; \}

###### kind

> **kind**: `"candidate-profile"`

###### profile

> **profile**: `AgentCandidateProfile`

Already converted to the closed, secret-free candidate profile contract.

***

### AgentCandidateCodeSource

> **AgentCandidateCodeSource** = `AgentCandidateCodeDisabled` \| `AgentCandidateCodeNoOp` \| [`AgentCandidateCodeSurfaceSource`](#agentcandidatecodesurfacesource)

**`Experimental`**

Explicit control/no-op code or one finalized CodeSurface whose bytes must still verify.

***

### AgentCandidateBundleInput

> **AgentCandidateBundleInput** = `Omit`\<`AgentCandidateBundle`, `"digest"`\>

**`Experimental`**

Exact candidate wire shape before the runtime computes its canonical digest.

***

### AgentCandidateExecutionFailureClass

> **AgentCandidateExecutionFailureClass** = `"pre-model-infrastructure"` \| `"execution"` \| `"post-model-infrastructure"` \| `"unknown"`

**`Experimental`**

Only the first class is retryable, and only when the closed model ledger has zero calls.

***

### AgentCandidateExecutionTerminalResult

> **AgentCandidateExecutionTerminalResult** = \{ `status`: `"succeeded"`; `usage`: `AgentCandidateFixedSpend`; `modelSettlement`: `AgentCandidateArtifactRef`; `taskOutcome`: `AgentCandidateArtifactRef`; `benchmarkResult`: `AgentCandidateArtifactRef`; `runReceipt`: `AgentCandidateArtifactRef`; \} \| \{ `status`: `"failed"`; `failureClass`: [`AgentCandidateExecutionFailureClass`](#agentcandidateexecutionfailureclass); `usage`: `AgentCandidateFixedSpend`; `modelSettlement`: `AgentCandidateArtifactRef`; `failureEvidence?`: `AgentCandidateArtifactRef`; \}

**`Experimental`**

Evaluator-owned terminal facts staged durably before the terminal CAS.

***

### AgentCandidateExecutionTerminalRecord

> **AgentCandidateExecutionTerminalRecord** = [`AgentCandidateExecutionTerminalResult`](#agentcandidateexecutionterminalresult) & `object`

**`Experimental`**

Durable terminal record for one acquired execution attempt.

#### Type Declaration

##### executionId

> `readonly` **executionId**: `string`

##### attempt

> `readonly` **attempt**: `number`

##### bundleDigest

> `readonly` **bundleDigest**: `Sha256Digest`

##### executionPlanDigest

> `readonly` **executionPlanDigest**: `Sha256Digest`

##### preparationEvidence

> `readonly` **preparationEvidence**: [`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim)\[`"preparationEvidence"`\]

##### terminalDigest

> `readonly` **terminalDigest**: `Sha256Digest`

RFC 8785 SHA-256 of this record with `terminalDigest` omitted.

***

### AgentCandidateExecutionPhase

> **AgentCandidateExecutionPhase** = `"claimed"` \| `"candidate-may-run"`

**`Experimental`**

Monotonic durable phase: the second value means candidate code could have started.

***

### AgentCandidateExecutionClaimResult

> **AgentCandidateExecutionClaimResult** = \{ `acquired`: `true`; `claim`: [`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim); `lease`: [`AgentCandidateExecutionLease`](#agentcandidateexecutionlease); \} \| \{ `acquired`: `false`; `reason`: `"already-claimed"`; `claim`: [`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim); `exactReplay`: `boolean`; \} \| \{ `acquired`: `false`; `reason`: `"retry-not-eligible"`; `claim`: [`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim); `detail`: [`AgentCandidateRetryRejection`](#agentcandidateretryrejection); \}

**`Experimental`**

Result of atomically claiming one execution attempt.

#### Union Members

##### Type Literal

\{ `acquired`: `true`; `claim`: [`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim); `lease`: [`AgentCandidateExecutionLease`](#agentcandidateexecutionlease); \}

***

##### Type Literal

\{ `acquired`: `false`; `reason`: `"already-claimed"`; `claim`: [`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim); `exactReplay`: `boolean`; \}

###### acquired

> `readonly` **acquired**: `false`

###### reason

> `readonly` **reason**: `"already-claimed"`

###### claim

> `readonly` **claim**: [`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim)

The durable winner already occupying this execution-attempt slot.

###### exactReplay

> `readonly` **exactReplay**: `boolean`

True only when every signed claim field matches the durable winner.

***

##### Type Literal

\{ `acquired`: `false`; `reason`: `"retry-not-eligible"`; `claim`: [`AgentCandidateExecutionClaim`](#agentcandidateexecutionclaim); `detail`: [`AgentCandidateRetryRejection`](#agentcandidateretryrejection); \}

***

### AgentCandidateExecutionFinishResult

> **AgentCandidateExecutionFinishResult** = \{ `finished`: `true`; `terminal`: [`AgentCandidateExecutionTerminalRecord`](#agentcandidateexecutionterminalrecord); \} \| \{ `finished`: `false`; `terminal`: [`AgentCandidateExecutionTerminalRecord`](#agentcandidateexecutionterminalrecord); `exactReplay`: `boolean`; \}

**`Experimental`**

Result of atomically recording an attempt's terminal facts.

#### Union Members

##### Type Literal

\{ `finished`: `true`; `terminal`: [`AgentCandidateExecutionTerminalRecord`](#agentcandidateexecutionterminalrecord); \}

***

##### Type Literal

\{ `finished`: `false`; `terminal`: [`AgentCandidateExecutionTerminalRecord`](#agentcandidateexecutionterminalrecord); `exactReplay`: `boolean`; \}

###### finished

> `readonly` **finished**: `false`

###### terminal

> `readonly` **terminal**: [`AgentCandidateExecutionTerminalRecord`](#agentcandidateexecutionterminalrecord)

###### exactReplay

> `readonly` **exactReplay**: `boolean`

True when a repeated finish supplied the same terminal digest.

***

### AgentCandidateExecutionStageResult

> **AgentCandidateExecutionStageResult** = \{ `staged`: `true`; `terminal`: [`AgentCandidateExecutionTerminalRecord`](#agentcandidateexecutionterminalrecord); \} \| \{ `staged`: `false`; `terminal`: [`AgentCandidateExecutionTerminalRecord`](#agentcandidateexecutionterminalrecord); `exactReplay`: `boolean`; \}

**`Experimental`**

Result of durably staging the one immutable terminal outbox entry.

***

### AgentCandidateExecutionPhaseResult

> **AgentCandidateExecutionPhaseResult** = \{ `marked`: `true`; `phase`: `"candidate-may-run"`; \} \| \{ `marked`: `false`; `phase`: `"candidate-may-run"`; \}

**`Experimental`**

Result of crossing the irreversible candidate-may-run boundary.

***

### AgentCandidateRetryRejection

> **AgentCandidateRetryRejection** = `"prior-attempt-missing"` \| `"prior-attempt-running"` \| `"prior-attempt-succeeded"` \| `"prior-attempt-spent-model-calls"` \| `"prior-attempt-not-pre-model-infrastructure"` \| `"retry-lineage-mismatch"`

**`Experimental`**

***

### CandidateExecutionPlacement

> **CandidateExecutionPlacement**\<`Format`\> = [`ExecutePreparedAgentCandidateOptions`](#executepreparedagentcandidateoptions)\<`Format`\> \| ((`prepared`) => [`ExecutePreparedAgentCandidateOptions`](#executepreparedagentcandidateoptions)\<`Format`\> \| `Promise`\<[`ExecutePreparedAgentCandidateOptions`](#executepreparedagentcandidateoptions)\<`Format`\>\>)

**`Experimental`**

#### Type Parameters

##### Format

`Format` *extends* [`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat)

***

### AgentCandidateModelGrantRunReservationInput

> **AgentCandidateModelGrantRunReservationInput** = `Omit`\<[`AgentCandidateModelGrantReserveInput`](#agentcandidatemodelgrantreserveinput), `"resolved"`\>

**`Experimental`**

Reservation fields supplied by a caller before Runtime resolves the model.

***

### AgentCandidateModelGrantReserveInput

> **AgentCandidateModelGrantReserveInput** = `Parameters`\<[`AgentCandidateModelPort`](#agentcandidatemodelport)\[`"reserveGrant"`\]\>\[`0`\]

**`Experimental`**

***

### AgentCandidateOutputPurpose

> **AgentCandidateOutputPurpose** = `"execution-plan"` \| `"graph-invocation"` \| `"materialization-receipt"` \| `"candidate-workspace-manifest"` \| `"candidate-workspace-archive"` \| `"candidate-workspace-file"` \| `"task-manifest"` \| `"task-archive"` \| `"task-patch"` \| `"task-output"` \| `"task-outcome"` \| `"memory-after-manifest"` \| `"memory-after-archive"` \| `"grader-evidence"` \| `"benchmark-result"` \| `"model-settlement"` \| `"trace"` \| `"executor-native-evidence"` \| `"executor-capture"` \| `"run-receipt"` \| `"knowledge-retrieval-config"` \| `"knowledge-evaluation"` \| `"failure-evidence"`

**`Experimental`**

***

### AgentCandidateModelLimits

> **AgentCandidateModelLimits** = `Pick`\<`AgentCandidateExecutionLimits`, `"maxModelCalls"` \| `"maxInputTokens"` \| `"maxOutputTokens"` \| `"maxCostUsd"`\> & `object`

**`Experimental`**

Limits mechanically enforced by the evaluator-owned model gateway.

#### Type Declaration

##### maxTotalTokens?

> `optional` **maxTotalTokens?**: `number`

Optional caller-declared cap across input and output tokens.

***

### AgentCandidateProtectedModelSettlementCall

> **AgentCandidateProtectedModelSettlementCall** = `AgentCandidateModelSettlementCall` & `object`

**`Experimental`**

Protected-port wire call with the gateway's counted input total preserved.

#### Type Declaration

##### accountedInputTokens

> **accountedInputTokens**: `number`

***

### AgentCandidateExecutionFormat

> **AgentCandidateExecutionFormat** = `"experiment"` \| `"search"`

**`Experimental`**

***

### AgentCandidateExecutionDocuments

> **AgentCandidateExecutionDocuments** = `object`

**`Experimental`**

The signed cell, plan and materialization receipt for each execution format.

#### Properties

##### experiment

> **experiment**: `object`

###### cell

> **cell**: `AgentCandidateRunCell`

###### plan

> **plan**: `AgentCandidateExecutionPlanEvidence`

###### materialization

> **materialization**: `AgentCandidateMaterializationReceipt`

##### search

> **search**: `object`

###### cell

> **cell**: `AgentCandidateSearchRunCell`

###### plan

> **plan**: `AgentCandidateSearchExecutionPlanEvidence`

###### materialization

> **materialization**: `AgentCandidateSearchMaterializationReceipt`

***

### AgentCandidateExecutorTaskOutcomeCapture

> **AgentCandidateExecutorTaskOutcomeCapture** = \{ `kind`: `"workspace"`; `resultTree`: `string`; `afterState`: `AgentCandidateWorkspaceManifestMaterial`; `archive`: `Uint8Array`; `gitDiff`: `Uint8Array`; \} \| \{ `kind`: `"output"`; `bytes`: `Uint8Array`; \}

**`Experimental`**

Raw evaluator capture made only after the candidate process is dead.

#### Union Members

##### Type Literal

\{ `kind`: `"workspace"`; `resultTree`: `string`; `afterState`: `AgentCandidateWorkspaceManifestMaterial`; `archive`: `Uint8Array`; `gitDiff`: `Uint8Array`; \}

###### kind

> `readonly` **kind**: `"workspace"`

###### resultTree

> `readonly` **resultTree**: `string`

Claimed final tree. The runtime recomputes it independently from `gitDiff`.

###### afterState

> `readonly` **afterState**: `AgentCandidateWorkspaceManifestMaterial`

Complete evaluator-captured workspace description after candidate execution.

###### archive

> `readonly` **archive**: `Uint8Array`

Reproducible workspace archive corresponding to `afterState`.

###### gitDiff

> `readonly` **gitDiff**: `Uint8Array`

Exact binary patch from the signed task base to `afterState`.

***

##### Type Literal

\{ `kind`: `"output"`; `bytes`: `Uint8Array`; \}

###### kind

> `readonly` **kind**: `"output"`

###### bytes

> `readonly` **bytes**: `Uint8Array`

Exact evaluator-captured final output bytes.

***

### PersistedTaskOutcomeEvidence

> **PersistedTaskOutcomeEvidence**\<`Kind`\> = `Omit`\<`AgentCandidateTaskOutcomeEvidence`, `"material"`\> & `object`

**`Experimental`**

Immutable evaluator evidence retained with a verified candidate task outcome.

#### Type Parameters

##### Kind

`Kind` *extends* `AgentCandidateTaskOutcomeMaterial`\[`"outcome"`\]\[`"kind"`\]

#### Type Declaration

##### artifact

> `readonly` **artifact**: `AgentCandidateArtifactRef`

##### material

> `readonly` **material**: `Omit`\<`AgentCandidateTaskOutcomeMaterial`, `"outcome"`\> & `object`

###### Type Declaration

###### outcome

> `readonly` **outcome**: `Extract`\<`AgentCandidateTaskOutcomeMaterial`\[`"outcome"`\], \{ `kind`: `Kind`; \}\>

***

### VerifiedAgentCandidateTaskOutcome

> **VerifiedAgentCandidateTaskOutcome** = \{ `kind`: `"workspace"`; `evidence`: [`PersistedTaskOutcomeEvidence`](#persistedtaskoutcomeevidence)\<`"workspace"`\>; `patch`: `Uint8Array`; `[verifiedTaskOutcomeBrand]`: `true`; \} \| \{ `kind`: `"output"`; `evidence`: [`PersistedTaskOutcomeEvidence`](#persistedtaskoutcomeevidence)\<`"output"`\>; `spec`: `AgentCandidateTaskOutputSpec`; `bytes`: `Uint8Array`; `[verifiedTaskOutcomeBrand]`: `true`; \}

**`Experimental`**

Branded task outcome that has survived independent evaluator verification.

***

### AgentCandidateRunFinalization

> **AgentCandidateRunFinalization** = \{ `succeeded`: `true`; `receipt`: [`CanonicalCandidateDocument`](#canonicalcandidatedocument)\<`AgentCandidateRunReceipt`\>; `artifacts`: \{ `executorCapture`: `AgentCandidateArtifactRef`; `modelSettlement`: `AgentCandidateArtifactRef`; `taskOutcome`: `AgentCandidateArtifactRef`; `benchmarkResult`: `AgentCandidateArtifactRef`; `runReceipt`: `AgentCandidateArtifactRef`; \}; \} \| \{ `succeeded`: `false`; `reason`: `string`; `partial`: \{ `executionId`: `string`; `bundleDigest`: `Sha256Digest`; `executionPlanDigest`: `Sha256Digest`; `materializationReceiptDigest`: `Sha256Digest`; `termination?`: `AgentCandidateTermination`; \}; `usage`: `AgentCandidateFixedSpend` \| `null`; \}

**`Experimental`**

#### Union Members

##### Type Literal

\{ `succeeded`: `true`; `receipt`: [`CanonicalCandidateDocument`](#canonicalcandidatedocument)\<`AgentCandidateRunReceipt`\>; `artifacts`: \{ `executorCapture`: `AgentCandidateArtifactRef`; `modelSettlement`: `AgentCandidateArtifactRef`; `taskOutcome`: `AgentCandidateArtifactRef`; `benchmarkResult`: `AgentCandidateArtifactRef`; `runReceipt`: `AgentCandidateArtifactRef`; \}; \}

***

##### Type Literal

\{ `succeeded`: `false`; `reason`: `string`; `partial`: \{ `executionId`: `string`; `bundleDigest`: `Sha256Digest`; `executionPlanDigest`: `Sha256Digest`; `materializationReceiptDigest`: `Sha256Digest`; `termination?`: `AgentCandidateTermination`; \}; `usage`: `AgentCandidateFixedSpend` \| `null`; \}

###### succeeded

> **succeeded**: `false`

###### reason

> **reason**: `string`

###### partial

> **partial**: `object`

###### partial.executionId

> **executionId**: `string`

###### partial.bundleDigest

> **bundleDigest**: `Sha256Digest`

###### partial.executionPlanDigest

> **executionPlanDigest**: `Sha256Digest`

###### partial.materializationReceiptDigest

> **materializationReceiptDigest**: `Sha256Digest`

###### partial.termination?

> `optional` **termination?**: `AgentCandidateTermination`

###### usage

> **usage**: `AgentCandidateFixedSpend` \| `null`

Independent evaluator-gateway usage, even when execution or trace capture failed.

***

### AgentCandidateWorkspaceSnapshotReferences

> **AgentCandidateWorkspaceSnapshotReferences** = `Pick`\<`AgentCandidateWorkspaceSnapshotEvidence`, `"kind"` \| `"digest"`\> & `object`

**`Experimental`**

The canonical workspace evidence without manifest material or embedded file bytes.

#### Type Declaration

##### manifest

> `readonly` **manifest**: `AgentCandidateArtifactRef`

##### archive

> `readonly` **archive**: `AgentCandidateArtifactRef`

***

### CaptureAgentWorkspaceSnapshotOptions

> **CaptureAgentWorkspaceSnapshotOptions** = `Omit`\<[`CaptureAgentCandidateWorkspaceOptions`](#captureagentcandidateworkspaceoptions), `"artifactPersistence"`\> & `object`

**`Experimental`**

#### Type Declaration

##### artifactPersistence

> **artifactPersistence**: `NonNullable`\<[`CaptureAgentCandidateWorkspaceOptions`](#captureagentcandidateworkspaceoptions)\[`"artifactPersistence"`\]\>

***

### WorkspaceTreeAlgorithm

> **WorkspaceTreeAlgorithm** = `"tree-v1"` \| `"portable-tree-v1"`

**`Experimental`**

`'tree-v1'` records a file's exact permission bits. `'portable-tree-v1'` records the two modes
Git stores — `755` when any execute bit is set, `644` otherwise, and `755` for a directory — so a
digest survives a checkout whose umask differs. Both stamp the algorithm into the digest, so one
tree cannot produce the same digest under both.

***

### WorkspaceTreeEntryPolicy

> **WorkspaceTreeEntryPolicy** = `"refuse"` \| `"exclude"`

**`Experimental`**

What a walk does with an entry it refuses to describe: fail, or record and continue.

***

### WorkspaceTreeExclusionReason

> **WorkspaceTreeExclusionReason** = `"absolute-symlink"` \| `"symlink-escapes-tree"` \| `"symlink-resolves-outside-tree"` \| `"unresolved-symlink"` \| `"entry-disappeared"`

**`Experimental`**

Why one entry contributed its name instead of its content.

## Functions

### candidateWorkspaceManifest()

> **candidateWorkspaceManifest**(`files`, `options?`): `AgentCandidateWorkspaceManifestMaterial`

**`Experimental`**

Build the canonical manifest for files a caller already holds — the shape a remote executor
returns. Pass `portableTree` to record Git's two file modes instead of exact permission bits, and
pass the same flag to every verify that reads the result.

#### Parameters

##### files

readonly `object`[]

##### options?

###### portableTree?

`boolean`

#### Returns

`AgentCandidateWorkspaceManifestMaterial`

***

### captureAgentCodeCandidateWorkspace()

> **captureAgentCodeCandidateWorkspace**(`source`, `options?`): `Promise`\<[`CapturedAgentCandidateWorkspace`](#capturedagentcandidateworkspace)\>

**`Experimental`**

Capture executable files from the exact finalized Git tree, without Git
metadata or mutable/ignored worktree files in a candidate-role archive.

#### Parameters

##### source

`Pick`\<[`AgentCandidateCodeSurfaceSource`](#agentcandidatecodesurfacesource), `"surface"` \| `"worktreeDir"`\>

##### options?

`Omit`\<[`CaptureAgentCandidateWorkspaceOptions`](#captureagentcandidateworkspaceoptions), `"includeRepository"` \| `"repositoryContents"`\> = `{}`

#### Returns

`Promise`\<[`CapturedAgentCandidateWorkspace`](#capturedagentcandidateworkspace)\>

***

### buildAgentCandidateBundle()

> **buildAgentCandidateBundle**(`input`): `AgentCandidateBundle`

**`Experimental`**

Compile one measured profile/code candidate into the immutable execution
contract. Code bytes are re-read and verified by agent-eval before they are
embedded. The returned bundle is schema-validated, canonically digested, and
deeply immutable; call `verifyAgentCandidateBundle` at the execution boundary
to re-read external memory, repository, and workspace artifacts.

#### Parameters

##### input

[`BuildAgentCandidateBundleInput`](#buildagentcandidatebundleinput)

#### Returns

`AgentCandidateBundle`

***

### sealAgentCandidateBundle()

> **sealAgentCandidateBundle**(`input`): `AgentCandidateBundle`

**`Experimental`**

Validate and content-address a candidate bundle before it crosses an approval boundary.

#### Parameters

##### input

[`AgentCandidateBundleInput`](#agentcandidatebundleinput)

#### Returns

`AgentCandidateBundle`

***

### disposePreparedAgentCandidateExecution()

> **disposePreparedAgentCandidateExecution**(`prepared`, `options?`): `Promise`\<\{ `disposed`: `true`; \}\>

**`Experimental`**

Revoke reservations held by a prepared candidate that will not be executed.

#### Parameters

##### prepared

[`PreparedAgentCandidateExecution`](#preparedagentcandidateexecution)\<[`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat)\>

##### options?

[`DisposePreparedAgentCandidateOptions`](#disposepreparedagentcandidateoptions) = `{}`

#### Returns

`Promise`\<\{ `disposed`: `true`; \}\>

***

### exactProcessProviderAsCandidateExecutor()

> **exactProcessProviderAsCandidateExecutor**(`options`): [`AgentCandidateExecutorPort`](#agentcandidateexecutorport)\<[`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat)\>

**`Experimental`**

Adapt one neutral exact-process provider to Runtime's trusted candidate boundary.

#### Parameters

##### options

[`ExactProcessCandidateExecutorOptions`](#exactprocesscandidateexecutoroptions)

#### Returns

[`AgentCandidateExecutorPort`](#agentcandidateexecutorport)\<[`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat)\>

***

### executePreparedAgentCandidate()

> **executePreparedAgentCandidate**\<`Format`\>(`prepared`, `options`): `Promise`\<[`AgentCandidateRunFinalization`](#agentcandidaterunfinalization)\>

**`Experimental`**

Executes and finalizes one durably claimed candidate without exposing an unproven result.

#### Type Parameters

##### Format

`Format` *extends* [`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat)

#### Parameters

##### prepared

[`PreparedAgentCandidateExecution`](#preparedagentcandidateexecution)\<`Format`\>

##### options

[`ExecutePreparedAgentCandidateOptions`](#executepreparedagentcandidateoptions)\<`Format`\>

#### Returns

`Promise`\<[`AgentCandidateRunFinalization`](#agentcandidaterunfinalization)\>

***

### captureAgentCandidateTaskPatch()

> **captureAgentCandidateTaskPatch**(`options`): `Promise`\<\{ `kind`: `"workspace"`; `resultTree`: `string`; `afterState`: `AgentCandidateWorkspaceManifestMaterial`; `archive`: `Uint8Array`; `gitDiff`: `Uint8Array`; \}\>

**`Experimental`**

Reconstruct the workspace capture from an evaluator-owned binary diff.

#### Parameters

##### options

[`CaptureAgentCandidateTaskPatchOptions`](#captureagentcandidatetaskpatchoptions)

#### Returns

`Promise`\<\{ `kind`: `"workspace"`; `resultTree`: `string`; `afterState`: `AgentCandidateWorkspaceManifestMaterial`; `archive`: `Uint8Array`; `gitDiff`: `Uint8Array`; \}\>

***

### readCandidateGitTreeFiles()

> **readCandidateGitTreeFiles**(`repositoryRoot`, `tree`, `environment?`, `limits?`, `options?`): `Promise`\<`object`[]\>

**`Experimental`**

Read the exact regular files and contained symbolic links of one signed Git tree.

#### Parameters

##### repositoryRoot

`string`

##### tree

`string`

##### environment?

`Record`\<`string`, `string`\> = `{}`

##### limits?

###### maxFiles

`number`

###### maxFileBytes

`number`

###### maxTotalFileBytes

`number`

##### options?

###### maxOutputBytes?

`number`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<`object`[]\>

***

### loadPreparedAgentCandidateGraph()

> **loadPreparedAgentCandidateGraph**(`prepared`, `options`): `Promise`\<[`LoadedGraphFile`](runtime.md#loadedgraphfile)\>

**`Experimental`**

Load the exact graph and apply its prepared candidate profile without changing its checks.
The evaluator retains ownership of the execution, model access and independent grader.

#### Parameters

##### prepared

[`PreparedAgentCandidateExecution`](#preparedagentcandidateexecution)\<`"experiment"`\> \| [`PreparedAgentCandidateExecution`](#preparedagentcandidateexecution)\<`"search"`\>

##### options

[`LoadPreparedAgentCandidateGraphOptions`](#loadpreparedagentcandidategraphoptions)

#### Returns

`Promise`\<[`LoadedGraphFile`](runtime.md#loadedgraphfile)\>

***

### prepareAgentCandidateExecution()

> **prepareAgentCandidateExecution**(`candidate`, `task`, `ports`, `options?`): `Promise`\<[`PreparedAgentCandidateExecution`](#preparedagentcandidateexecution)\<`"experiment"`\>\>

**`Experimental`**

Materializes a verified candidate into one immutable evaluator-owned execution plan.

#### Parameters

##### candidate

[`VerifiedAgentCandidate`](#verifiedagentcandidate)

##### task

[`AgentCandidateTaskExecution`](#agentcandidatetaskexecution)

##### ports

[`AgentCandidateExecutionPorts`](#agentcandidateexecutionports)

##### options?

[`PrepareAgentCandidateExecutionOptions`](intelligence.md#prepareagentcandidateexecutionoptions) = `{}`

#### Returns

`Promise`\<[`PreparedAgentCandidateExecution`](#preparedagentcandidateexecution)\<`"experiment"`\>\>

***

### freezeGenericAgentCandidateProfile()

> **freezeGenericAgentCandidateProfile**(`input`): `AgentCandidateProfile`

**`Experimental`**

Convert only behavior-preserving generic profile fields into the closed candidate contract.

#### Parameters

##### input

`AgentProfile`

#### Returns

`AgentCandidateProfile`

***

### assertCandidateProfileBinding()

> **assertCandidateProfileBinding**(`measuredInput`, `bundled`): `void`

**`Experimental`**

Prove the measured generic profile and sealed candidate profile describe the same behavior.

#### Parameters

##### measuredInput

`unknown`

##### bundled

`AgentCandidateProfile`

#### Returns

`void`

***

### parseExactAgentProfileDiff()

> **parseExactAgentProfileDiff**(`input`, `label`): `AgentProfileDiff`

**`Experimental`**

Parse a profile diff without silently discarding unsupported fields.

#### Parameters

##### input

`unknown`

##### label

`string`

#### Returns

`AgentProfileDiff`

***

### applyExactAgentProfileDiff()

> **applyExactAgentProfileDiff**(`baseInput`, `diffInput`, `label`): `AgentProfile`

**`Experimental`**

Apply one exact diff and reject any value that cannot be preserved canonically.

#### Parameters

##### baseInput

`unknown`

##### diffInput

`unknown`

##### label

`string`

#### Returns

`AgentProfile`

***

### agentCandidateProfileAsAgentProfile()

> **agentCandidateProfileAsAgentProfile**(`candidate`): `AgentProfile`

**`Experimental`**

Convert the candidate profile contract into the portable interface profile it represents.

#### Parameters

##### candidate

`AgentCandidateProfile`

#### Returns

`AgentProfile`

***

### runProtectedAgentCandidateModelGrant()

> **runProtectedAgentCandidateModelGrant**\<`TResult`\>(`options`): `Promise`\<[`RunProtectedAgentCandidateModelGrantResult`](#runprotectedagentcandidatemodelgrantresult)\<`TResult`\>\>

**`Experimental`**

Run one bounded unit under a protected model grant.

Runtime owns the grant lifecycle; callers own the unit boundary and any
durable scheduling or accounting around it. A reserved grant is settled
after activation failure or callback failure, and the callback error is
preserved when settlement also fails.

#### Type Parameters

##### TResult

`TResult`

#### Parameters

##### options

[`RunProtectedAgentCandidateModelGrantOptions`](#runprotectedagentcandidatemodelgrantoptions)\<`TResult`\>

#### Returns

`Promise`\<[`RunProtectedAgentCandidateModelGrantResult`](#runprotectedagentcandidatemodelgrantresult)\<`TResult`\>\>

***

### createProtectedAgentCandidateModelPort()

> **createProtectedAgentCandidateModelPort**(`options`): [`AgentCandidateModelPort`](#agentcandidatemodelport)

**`Experimental`**

Bind a protected model-grant service to the immutable candidate runtime.

The service remains the authority for expiry, admission, revocation, and
metering. This adapter independently checks every response before allowing
it to cross into candidate execution or durable receipt finalization.

#### Parameters

##### options

[`CreateProtectedAgentCandidateModelPortOptions`](#createprotectedagentcandidatemodelportoptions)

#### Returns

[`AgentCandidateModelPort`](#agentcandidatemodelport)

***

### redactProtectedValue()

> **redactProtectedValue**\<`T`\>(`value`, `protectedValues`): `object`

**`Experimental`**

Redact protected values at the first persistence boundary, including object keys and bytes.

#### Type Parameters

##### T

`T`

#### Parameters

##### value

`T`

##### protectedValues

readonly `string`[]

#### Returns

`object`

##### value

> **value**: `T`

##### report

> **report**: [`ProtectedRedactionReport`](https://github.com/tangle-network/agent-runtime/blob/main/src/candidate-execution/protected-redaction.ts)

***

### runProtectedCandidateGraph()

> **runProtectedCandidateGraph**\<`Format`\>(`request`, `options`): `Promise`\<`Pick`\<`AgentCandidateGraphExecution`, `"runId"` \| `"graphDigest"` \| `"invocationDigest"`\> & `object`\>

**`Experimental`**

Run the invocation received at a protected executor boundary, with an evaluator-owned
run directory and isolated action ports. The caller captures the exact task artifact after
process closure and passes its digest with this record to protected finalization.

#### Type Parameters

##### Format

`Format` *extends* [`AgentCandidateExecutionFormat`](#agentcandidateexecutionformat)

#### Parameters

##### request

[`AgentCandidateExecutorRequest`](#agentcandidateexecutorrequest)\<`Format`\>

##### options

[`RunProtectedCandidateGraphOptions`](#runprotectedcandidategraphoptions)

#### Returns

`Promise`\<`Pick`\<`AgentCandidateGraphExecution`, `"runId"` \| `"graphDigest"` \| `"invocationDigest"`\> & `object`\>

***

### verifyAgentCandidateBundle()

> **verifyAgentCandidateBundle**(`input`, `ports`): `Promise`\<[`VerifiedAgentCandidate`](#verifiedagentcandidate)\>

**`Experimental`**

Verifies every digest, resource, workspace, and Git object in a candidate bundle.

#### Parameters

##### input

`unknown`

##### ports

[`AgentCandidateVerificationPorts`](#agentcandidateverificationports)

#### Returns

`Promise`\<[`VerifiedAgentCandidate`](#verifiedagentcandidate)\>

***

### captureAgentCandidateWorkspace()

> **captureAgentCandidateWorkspace**(`rootInput`, `options?`): `Promise`\<[`CapturedAgentCandidateWorkspace`](#capturedagentcandidateworkspace)\>

**`Experimental`**

Capture one exact regular-file workspace for immutable candidate execution.

#### Parameters

##### rootInput

`string`

##### options?

[`CaptureAgentCandidateWorkspaceOptions`](#captureagentcandidateworkspaceoptions) = `{}`

#### Returns

`Promise`\<[`CapturedAgentCandidateWorkspace`](#capturedagentcandidateworkspace)\>

***

### createAgentCandidateWorkspacePort()

> **createAgentCandidateWorkspacePort**(`options?`): [`AgentCandidateWorkspacePort`](#agentcandidateworkspaceport)

**`Experimental`**

Create the standard bounded materializer for candidate execution ports.

#### Parameters

##### options?

[`CreateAgentCandidateWorkspacePortOptions`](#createagentcandidateworkspaceportoptions) = `{}`

#### Returns

[`AgentCandidateWorkspacePort`](#agentcandidateworkspaceport)

***

### captureAgentCandidateWorkspaceFiles()

> **captureAgentCandidateWorkspaceFiles**(`input`, `options?`): `Promise`\<[`CapturedAgentCandidateWorkspace`](#capturedagentcandidateworkspace)\>

**`Experimental`**

Capture detached files returned by a remote executor into the standard archive.

#### Parameters

##### input

readonly [`AgentCandidateExecutorWorkspaceFile`](#agentcandidateexecutorworkspacefile)[]

##### options?

`Omit`\<[`CaptureAgentCandidateWorkspaceOptions`](#captureagentcandidateworkspaceoptions), `"includeRepository"` \| `"repositoryContents"`\> = `{}`

#### Returns

`Promise`\<[`CapturedAgentCandidateWorkspace`](#capturedagentcandidateworkspace)\>

***

### captureAgentCandidateWorkspaceToArtifacts()

> **captureAgentCandidateWorkspaceToArtifacts**(`rootInput`, `options`): `Promise`\<\{ `snapshot`: `AgentCandidateWorkspaceSnapshotEvidence`; \}\>

**`Experimental`**

Capture regular files to durable artifacts with memory bounded by the manifest and stream buffers.

#### Parameters

##### rootInput

`string`

##### options

[`CaptureAgentCandidateWorkspaceToArtifactsOptions`](#captureagentcandidateworkspacetoartifactsoptions)

#### Returns

`Promise`\<\{ `snapshot`: `AgentCandidateWorkspaceSnapshotEvidence`; \}\>

***

### captureAgentCandidateWorkspaceTreeToArtifacts()

> **captureAgentCandidateWorkspaceTreeToArtifacts**(`rootInput`, `options`): `Promise`\<[`AgentCandidateWorkspaceTree`](#agentcandidateworkspacetree)\>

**`Experimental`**

Store a workspace as a tree: each regular file the store does not already hold, then the
manifest. The store must find objects by content (`locate`) and stream them.

#### Parameters

##### rootInput

`string`

##### options

[`CaptureAgentCandidateWorkspaceToArtifactsOptions`](#captureagentcandidateworkspacetoartifactsoptions)

#### Returns

`Promise`\<[`AgentCandidateWorkspaceTree`](#agentcandidateworkspacetree)\>

***

### verifyAgentCandidateWorkspaceTree()

> **verifyAgentCandidateWorkspaceTree**(`tree`, `artifacts`, `options?`): `Promise`\<`AgentCandidateWorkspaceManifestMaterial`\>

**`Experimental`**

Read a tree back by its digest and confirm the store holds every file it names. Returns the
manifest; reading a file is `artifacts.read` of what `locate` returns for its digest.

#### Parameters

##### tree

`Pick`\<[`AgentCandidateWorkspaceTree`](#agentcandidateworkspacetree), `"digest"` \| `"manifest"`\>

##### artifacts

[`AgentCandidateArtifactPort`](#agentcandidateartifactport)

##### options?

###### limits?

`Partial`\<[`AgentCandidateWorkspaceArchiveLimits`](runtime.md#agentcandidateworkspacearchivelimits)\>

###### signal?

`AbortSignal`

#### Returns

`Promise`\<`AgentCandidateWorkspaceManifestMaterial`\>

***

### verifyAgentCandidateWorkspaceArtifacts()

> **verifyAgentCandidateWorkspaceArtifacts**(`input`): `Promise`\<`void`\>

**`Experimental`**

Verify durable regular-file workspace evidence without retaining archive or file contents.

#### Parameters

##### input

[`AgentCandidateWorkspaceArtifactsOptions`](#agentcandidateworkspaceartifactsoptions)

#### Returns

`Promise`\<`void`\>

***

### readAgentCandidateWorkspaceArtifactFiles()

> **readAgentCandidateWorkspaceArtifactFiles**(`input`): `Promise`\<`ReadonlyMap`\<`string`, `Uint8Array`\<`ArrayBufferLike`\>\>\>

**`Experimental`**

Read selected files only after the existing verifier has accepted the entire archive.

#### Parameters

##### input

[`AgentCandidateWorkspaceArtifactsOptions`](#agentcandidateworkspaceartifactsoptions) & `object`

#### Returns

`Promise`\<`ReadonlyMap`\<`string`, `Uint8Array`\<`ArrayBufferLike`\>\>\>

***

### materializeAgentCandidateWorkspaceFromArtifacts()

> **materializeAgentCandidateWorkspaceFromArtifacts**(`input`): `Promise`\<`void`\>

**`Experimental`**

Restore regular files into an empty destination after complete verification; paths selects a subset.

#### Parameters

##### input

[`AgentCandidateWorkspaceArtifactsOptions`](#agentcandidateworkspaceartifactsoptions) & `object`

#### Returns

`Promise`\<`void`\>

***

### captureAgentWorkspaceSnapshot()

> **captureAgentWorkspaceSnapshot**(`root`, `options`): `Promise`\<[`AgentCandidateWorkspaceSnapshotReferences`](#agentcandidateworkspacesnapshotreferences)\>

**`Experimental`**

Capture through the canonical archive owner and return references only.
The caller holds its existing private source workspace lease throughout capture, and binds
its public source provenance at the SDK boundary. Choose includeRepository and working-tree
explicitly when staged, dirty, deleted and unignored untracked Git files must travel.

#### Parameters

##### root

`string`

##### options

[`CaptureAgentWorkspaceSnapshotOptions`](#captureagentworkspacesnapshotoptions)

#### Returns

`Promise`\<[`AgentCandidateWorkspaceSnapshotReferences`](#agentcandidateworkspacesnapshotreferences)\>

***

### materializeAgentWorkspaceSnapshot()

> **materializeAgentWorkspaceSnapshot**(`input`): `Promise`\<`void`\>

**`Experimental`**

Restore canonical workspace references before an agent starts.
The SDK boundary validates source provenance and the accepted snapshot digest before this
byte-level composition runs. Artifact references identify content; the injected port owns
authorization. The archive owner verifies all files and Git state before publishing fresh
staging. Destinations present before or during artifact reads are refused. The caller owns
the allocation scope against other writers; Node directory rename is not atomic no-replace.

#### Parameters

##### input

[`MaterializeAgentWorkspaceSnapshotOptions`](#materializeagentworkspacesnapshotoptions)

#### Returns

`Promise`\<`void`\>
