# Reliability And Security

## Current recovery boundary

File-backed and fenced SQL runs persist original profile and invocation inputs before provider admission.
The journal records intent, environment, dispatch, and accepted result in order.
Child recovery uses the configured executor factory and validates the original request before reconnecting or replaying its idempotent admission.
Scope restores each live child's original identity, deadline, reservation, and shared worker slot before its manager acts.
Recovery waits for descendant admission, while managers and children can continue communicating before either finishes.
A child that resolves before descendant admission, including at its original deadline, reports its outcome through the parent scope without aborting siblings.
Unresolved executions remain pending; recovery does not extend their deadlines or authorize replacement work.
For an explicit cancelled recovery, pass the existing `RunCancellationReason` from `@tangle-network/agent-runtime/kernel` as the signal reason; it preserves source, message, operation and operator provenance.
On terminal resume, original leaf descriptors can be adopted for cleanup under the already-aborted signal; their executors never execute or recover.
Release confirms the exact native stop before destruction. Missing dispatch proof or an unknown stop keeps the source; unbound nested owners remain unconfirmed.
An accepted result can be reused after environment deletion.
A durable-store failure interrupts the controller and revokes further writes from that attempt.
Runtime joins local observers and preserves retained invocations for recovery using their original identity and deadline.
The pursuit records a failure when storage permits, without creating its terminal `result.json` guard.
After restoring storage, resume the same run; Runtime does not start a replacement invocation or a local restart loop.
If retained event observation fails, Runtime reads the exact terminal result before leaving the invocation unresolved.
An admitted retained stream that ends without a terminal event gets a bounded exact-result read.
Silence during event observation is bounded from the last event; the same exact-result read follows. `src/runtime/environment-provider/provider-execution-source.ts` owns retained event observation and exact-result reconciliation.
The exact result is terminal authority for the admitted turn; a provider must not resolve it while that turn is still running.
Runtime starts the exact-result read after the first validated event, or at the next scheduler turn if no event arrives.
Each pending event read gets one scheduler turn before an exact result can close a quiet subscription; terminal frames do not discard ready trailing evidence.
Runtime yields to the scheduler every 1,024 iterator frames, including duplicates, so a busy stream cannot starve result transport or cancellation.
If the exact result ends with a positioned terminal for that run and execution, the observer drains new, strictly advancing frames through that sequence. Duplicate, unpositioned, unrelated or later frames cannot extend this allowance. After the result settles, Runtime reads at most 1,024 frames outside that recorded progress across both subscriptions. Reaching the limit marks observation incomplete. A retained owner keeps the last replay position it read and records it on each `driver-attempt` record (`record.observed`); a later reconciliation of that execution, in the same process or after a restart, subscribes after it and reads only new frames, with observation recorded incomplete because an earlier attempt read the rest. A process that ends before its first attempt record replays from the first frame.
A valid exact result can settle a quiet open subscription, with incomplete observation recorded even if a terminal frame was seen. Incomplete token and dollar totals remain unknown while observed subtotals are retained; exact cumulative token usage can cover missing stream receipts, but a bare numeric cost is not a billing receipt.
Subscription cleanup cannot block that exact result or a provider contract verdict; native stop and source teardown retain their separate acknowledgement requirements.
This scheduler ordering does not certify that later provider or network events were observed.
Stream silence ends only the bounded observation, never the native invocation. The first quiet interval publishes `awaiting-result` with `since`; a further quiet interval on an open stream, or the first one after the stream closes, performs a bounded status diagnosis through the original retained handle. A verified running invocation resets the observation clock and keeps awaiting its exact result under the existing caller deadline and cancellation. An unobservable or ended source still returns typed pending evidence; silence alone never ends or replaces live native work. `RETAINED_AWAITING_RESULT_AFTER_MS` and `RETAINED_STATUS_READ_MS` in `provider-retained-observation.ts` own those bounds. A settled exact result still wins the race. Distinct provider frames reset the quiet clock; duplicate/status-only observations do not, and time blocked on downstream journal persistence is excluded. The retry loop's existing unchanged-pending and root-stop policies remain authoritative; this observer does not guess death or authorize a replacement dispatch.
While a subscription waits for its first frame or for a frame beyond the last replayed cursor, Runtime keeps the outstanding read through a running status response. A late frame can then advance the journal on the same execution.
Replay of an event with the same provider identity neither charges usage twice nor counts as new evidence, and changed content under that identity is a provider contract error.
Recovered results preserve incomplete event observation and a bounded, redacted error summary.
Runtime refuses settlement for received events with invalid identities and for unavailable or invalid exact results.
A retained provider contract violation stops automatic driver retries of the unchanged read.
It leaves the invocation unresolved, with its original admission and evidence available under the caller's retention policy.
After repairing the provider or reader, recovery reconnects to that exact execution; it does not dispatch replacement computation.
Transient transport and unavailable-result observations retain reconciliation retries.
Inside a run's declared deadline, a read of an admitted execution that loses its transport (a 5xx, a refused connection or a timed-out request to the environment or its exact result) is repeated within the same driver attempt on the same execution: Retry-After at least, then doubling to 30 s per wait, until the deadline or a cancel. real-work-benchmark-20261201a's root instead spent 16 driver attempts on such reads of one execution. A dispatch the provider never admitted, an answer naming another environment or session, and a terminal refusal of the result fail the read. A transport failure without a run deadline keeps its existing disposition. If the provider explicitly refuses placement, the event stream and exact-result read each use the configured capacity retry window. Both continue on the admitted execution.

Runtime journals the first transport refusal and one summary when a retained environment, reattachment or exact-result read finishes. The execution-evidence blob identifies the execution and operation and records the failure count, last HTTP status and longest provider advice. A read waits for the full Retry-After or absolute retry time, within the earlier of the manager and run deadlines.
An execution without sufficient recovery proof stays unresolved; it does not authorize replacement work.
An intent record proves durable admission intent, not whether the provider created an environment.
Driver attempt records and final failures preserve bounded, redacted cause chains.
Error summaries include valid numeric HTTP statuses even when the provider message omits them.
When retry failures differ, the final error includes the first failure before the last cause.
These summaries expose admission failures without authorizing replacement of unresolved executions.

Provider manager recovery restores the original task and accepted output for the current invocation.
A later deliberate manager invocation receives a separate input record.
Usage reconciliation credits only previously unrecorded spend and preserves unknown token or dollar channels.
Nested managers are reconstructed through the existing profile builder and retain their original finalizer.
Backend output alone cannot replace the manager's finalized output.
Recovery revokes journal writers on failure and drains writes already admitted before releasing ownership.
Cancellation and cleanup failures preserve accepted output; budget and execution-evidence violations remain failures.

The built-in provider recovery path supports one-shot, nonsteering execution.
A native seat change can continue in its retained environment only when the harness supports that operation and the selector confirms the grant. OpenCode uses a fresh environment for an independently admitted seat. The account owner receives the same authored stage and exhausted-seat exclusions. When the account returns a reset, the node parks without another model dispatch. The existing retained-work checkpoint and settlement rules apply to any environment replacement.

Retained execution does not create a steering capability the provider lacks.
Spawn-journal append validation keeps only rebuildable node, admission, and cursor indexes.
Healthy appends do not reload prior events; cold reads validate each record once.
File replacement, truncation, changed metadata, or a failed write invalidates the append index.
Recovery validates the actual retained bytes before accepting another append.
The index is not a second durable record or a cross-process ownership fence.
File-backed journal readers process a fixed file prefix one JSONL record at a time, rather than allocating the entire history as a string.
Observer restart verifies the complete digest chain while retaining only its last record.
Root-stream receipt hashing and event counting inspect the same raw-byte prefix, including any uncommitted tail in the hash.
A malformed committed record or a short snapshot read remains an error; only malformed unterminated tail records are ignored.
Public methods that return history arrays still retain their selected records in memory, and individual records remain subject to Node limits.
This removes the whole-file string limit; it is not constant-memory arbitrary replay or distributed snapshot isolation.
Observer records detach their inputs before queued I/O, so later hook mutations cannot rewrite the evidence being saved.
Completed director invocations reset the consecutive transport-failure counter even when the pursuit remains incomplete.
The failure-attempt, deadline, cancellation, and resource bounds still apply.
Successful incomplete invocations do not consume `driverRetry.maxAttempts`; only failed invocations consume that allowance.
A manager with a completion check declares a `continuation` policy: `maxBarren` and an optional deadline, with no continuation count.
The loop ends when the check passes, at a deadline when one is set, on a spent budget, or on cancellation.
After `maxBarren` turns in a row without progress, each further continuation waits a barren pause (5 minutes, doubling to 60) journaled as `barren-pause`; a barren streak never ends the run.
A turn that ends, a lost stream and a blocked tool are boundaries, never the end of the run.

The file run lock protects one local coordinator.
It does not fence provider mutations from a partitioned coordinator on another machine.
The additive `createFencedSqlRunContext` holds a SQL lease for the entire `runGraph`/`supervise` call.
Ownership takeover and publication compare-and-set the same head row; stale generations cannot publish or release a successor.
SQL stores retain the journal, content-addressed blobs, and owner-scoped coordination records without a local run directory.
A recorded invocation with no admission starts with its original keys because the intent is committed before any provider call.
Existing admissions still require original request validation and retained provider idempotency.
The SQL conformance fixtures forbid replacement-key escalation and test real SIGKILL and SIGSTOP/SIGCONT processes.
No deployed or live multi-provider recovery proof is claimed here.

An authenticated coordination listener bound to a wildcard accepts its actual local socket address and port.
This supports proxies that rewrite HTTP `Host` to the container's IP without trusting forwarded hostname headers.
Public endpoint initialization, configured credential audience, path, origin, and bearer checks remain mandatory.

The sections below define distributed requirements beyond this local recovery boundary.

Executor results carry an optional explicit execution outcome, separate from application output and scoring verdicts.
A failed provider turn settles its child as `down`, preserving its reason, measured spend, and content-addressed partial artifact.
The outcome keeps the provider's machine `errorCode` when the provider reports one.
A root driver turn that ends with a failed outcome is a driver failure under `driverRetry`, with the same bounds as a thrown failure.
A failure without a code is transient; a code the bridge never retries, such as `capability_denied`, is terminal.
So is Sandbox's `model_request_flagged`: the model provider's safeguards flagged a request, and the profile keeps its model instead of moving to another (`extensions["claude-code"].switchModelsOnFlag: false`). Nothing sends that work again by itself. The settlement names the code, and `nativeReportedModels` names every model the turn called.
A refusal for capacity is `unavailable`: HTTP 429, 503 or 529, or an upstream code such as the router's `provider_quota_exhausted` or `upstream_unavailable`, including on a retained reconciliation's exact-result read, so it pauses and never counts toward `pending-unresolved`.
So is Sandbox's 409 `NO_HOST_FITS_SHAPE` for a shape that fits (`its room is held placeable on <sku>`, signal `host-room-held`); one that names an exceeded dimension stays terminal.
A harness that prints the router's refusal as text keeps the code in it, so the text is read for that code; text can only lengthen a retry, never end a run.
A model provider's content-filter refusal, which Codex reports only as text under the generic `AGENT_EXECUTION_FAILED`, stays transient, because the filter does not refuse one prompt every time. Its 8th consecutive refusal stops the agent with `repeated-failure`, inside the outage window too, and names `refused by the model provider's content filter`: a nested manager settles `down` and its parent's next wake carries the reason; a root that opts into `pauseRootStops` pauses with the refusal on its `paused` row and re-enters, and one that does not ends with the reason in its error.
A nested manager whose harness turns end failed with the same text and code (ids and timestamps blanked) and gain nothing stops with `repeated-failure` at the third, inside the outage window too, and settles `down` with that error; a changed failure or any progress restarts the count.
`driverRetry.maxCauseFailures` (off by default) replaces that count: it bounds each cause in the node’s current allowance, including attempts by earlier processes, so failures of other causes between them, progress, completions and capacity waits erase none of it. Every rate limit is one cause, each failed attempt records the `cause` it counted under, and the attempt that reaches the bound stops `repeated-failure` with the count as `causeFailures`. Within a deadline, re-reading a live root execution after its transport dropped stays outside that count. A service restart preserves a recorded authored stop. An explicit operator reopen of the stopped node grants another allowance of the same size for that cause. The durable reopen names the operator and operation ID. Other causes retain their counts.
When a usage limit rotates a seat chain and the chain refuses the switch, the node keeps its seat and waits for the limit's declared reset, never past the deadline, before driving it again; that attempt's record carries `seatSwitch: 'refused'` and `resumeAt`.
A reconnect to admitted work that Sandbox answers 503 `SIDECAR_BUSY` waits under its Retry-After and reattaches the same execution inside the attempt that admitted it, within the window a placement refusal waits (the deadline, when there is one).
A turn the model provider refuses as longer than the model accepts (HTTP 400 with `upstream code 1261`, or a `context_length_exceeded` code) would be refused again on every retry of the same conversation, so it is not retried. When the provider still holds the node's retained environment and the node's last committed turn reads back under its content address, the next drive starts a new conversation in that environment, on the same seat, budget and deadline, from the original task, the coordinator's run state and the end of that turn's answer; the attempt records `contextTransition` with `outcome: 'started'` and charges no failure bound. A handoff that does not verify stops `terminal-error` (`outcome: 'refused'`) without creating another environment, and a new conversation refused the same way before it serves a turn stops `repeated-failure` (`outcome: 'repeated'`); neither pauses an opted-in root. When the run sets `driverRetry.maxCauseFailures`, each overflow counts toward that cause, including across handoffs and coordinator recovery. The bound-reaching overflow starts no new conversation.
A saved conversation that its harness cannot reopen (`session_rehydration_failed`, or Codex's `request "thread/resume" timed out`) is replaced the same way, with `contextTransition.overflow.kind: 'not-reopened'`. It is first retried once like any failure, unless the failure is one no retry clears, and that retry is counted apart from worker progress. A node with no committed turn has nothing to start from, so it stops and its error says so.
An `unavailable` failure pauses the driver, then re-enters it with the original task.
The pause starts at `driverRetry.unavailablePauseMs` (15 s) and doubles to `maxUnavailablePauseMs` (5 min).
A pause consumes neither `maxAttempts` nor `maxConsecutiveFailures`; only the deadline, the budget, cancellation and `enabled: false` end it.
A transient failure in which nothing ran (no tokens spent, no child settled, no progress) is an infrastructure outage, such as a Platform 502 during a restart.
Its streak is retried under the same rule until it has lasted `driverRetry.transientOutageMs` (15 min); after that `maxAttempts` and `maxConsecutiveFailures` apply.
A transient failure that spent tokens keeps those bounds from its first occurrence.
Every failure backoff and pause is jittered over the upper half of its value, so drivers cut off by one outage do not re-enter together.
Each pause is journaled as a `paused` event on the manager node, with the refused attempt's duration and the pause, as infrastructure time.
A provider-backed leaf whose turn is refused this way keeps its environment and pauses by the same rule.
It then continues in the same environment and harness session, with an instruction to pick up where it stopped.
The instruction names neither the provider nor the refusal.
Each continuation is the leaf's next invocation: a new `execution-input`, its own admissions, and its own result.
The refused turn's result stays in the journal, and each result carries the leaf's spend so far.
A continuation counts no iteration of its own, and each pause is journaled as a `paused` event on the leaf.
Only the leaf's deadline, cancellation and budget end its pauses; `ProviderExecutorOptions.unavailablePause: false` ends the leaf on the refused turn instead.
A process that stops during a continuation recovers that invocation in the same environment, and the leaf's identity stays its original task.
A leaf continues only on a retained provider path under a Scope, and not with workspace retention.

A leaf whose payer cannot afford its turn waits for the money, for at most `money-wait-seconds` (a day) from the first refusal.
After three refusals its computer sleeps, if the provider's environment offers `sleep` and `wake`, and it gives its environment place and its worker slot to another worker.
It tries again after 5 minutes, then at growing pauses up to an hour, and at once when another agent of the run gives money back.
A sleeping leaf keeps its budget reservation, so other workers cannot spend that part of the budget meanwhile.
When the day is over it settles down, and its computer is kept with its files; the reason names it, and no resume deletes it.
Its place is given back in any case, and the reason says if the stop was not confirmed.
A leaf whose provider cannot let a computer sleep waits only while another agent of the run is at work, or for `same-cause-attempts` refusals, and for an hour at most, because its computer costs money meanwhile; its computer and its files are then deleted.
If its manager ends the run first, the leaf's computer and its files are then deleted too, unless the run keeps them for a resume (`retainedAtSettlement: 'keep'`).
Each `paused` row of such a wait carries one plain line for the owner in `note`, `moneySince`, from which a resume counts the day on.
It has `keptEnvironment` only with `state: 'stopped'`, from the confirmed stop of the computer to its next start, or `state: 'left'`, when the leaf ended and left the environment to the run's owner.
After a restart only a `stopped` computer gives up its place; any other may run, so its stop is asked for first.
The next turn after a restart runs on the model that was chosen during the wait, as it does without one.

A manager can give a finished worker its work back: `steer_agent` to that worker, or `spawn_worker` with `continuity: 'resume'`, starts a new worker in the same environment, with its files and its conversation, a new budget and its own result (`SpawnOpts.returnable`, `SpawnOpts.returnTo`).
The manager gets the finished worker's result first; then the computer sleeps, if the provider's environment offers `sleep` and `wake`, and gives its environment place to another worker.
A wake waits for a place, for room and for money as a new worker does, and is asked for again after any other failure until the new worker's deadline, or for `capacityRetryWindowMs` without one. If the computer does not start again, the new worker gets no turn: it settles down with the reason, its environment is deleted, and the earlier result stays readable.
A computer that comes back with other files than its last stop left gets no turn, for this worker as for one that waited for money. It is stopped and kept, because what it has can be the only copy; the worker settles down and the reason names the computer. No resume deletes it.
If the provider rebuilt the computer from a backup, the new worker's task begins by saying so.
The computer is deleted when the manager ends, on `cancel_worker`, after `returned-worker-seconds` (a day), and at once when the provider does not confirm the stop or the run has no budget left for another round.
Where the provider has no such pair, the environment is deleted when the worker finishes.
Only leaf workers of the running manager process can be called back: not one that holds Runtime tools, such as a manager, not the items of a map or the nodes of a route, and none that finished before a restart.
A worker holds Runtime tools only when its profile names them, or when the run sets `inheritSpawnRights: true`.
At a public address, such a worker's computer gets the address of its own tools, and the secret that opens them, when it is created. Both end with the worker, and Runtime does not put others into a computer that exists.
A manager that moved to another seat still gets the same worker back: the worker goes on with the profile it ran, on the earlier seat.
A finished worker on a Bridge keeps no computer in Runtime, so no message reaches it. `spawn_worker` with the same profile and `continuity: 'resume'` goes on in its conversation, and the refused `steer_agent` says so.
The first confirmed stop names the files of the computer (`filesystemId`), and `files` in every later row of the wait keeps that name for the next `wake`.
A called-back worker, and one that goes on with more budget, writes a `paused` row with the signal `computer-started` before its first turn, when its `spawned` row does not name the files, when the computer was rebuilt, or when it never slept.
If the provider rebuilt the computer from a backup, the row has `files.restored`, and the next turn begins by telling the leaf that files outside its home directory may be missing.
If the computer comes back with other files, or the provider cannot say which, the leaf gets no further turn: its computer is stopped and kept, it settles down at once, and the reason says why.

A shared-box worker (`sharedBoxPlacement`) takes the same pause inside its own turn.
Its refused `opencode run` ends, and the worker waits by the same rule in its own directory.
It then runs `opencode run --session <id>` with the same continuation instruction.
Its turn stays one invocation: the refused run's error frame and spend stay in the turn's events, and the result counts the session's runs as `sessionRuns`.
Cancellation, the node's deadline and budget, and the turn's `timeoutMs` end its pauses; `SharedBoxPlacementOptions.unavailablePause: false` ends the turn on the refused run.
The failed result and its spend stay in the journal.
Its environment is handled as a successful turn's: it is not force-killed.
The retry starts a new invocation, which reuses the retained owner environment.
A retained owner whose provider reports its environment `failed` or `expired` instead starts a
new environment, restoring its latest confirmed workspace checkpoint when one exists.
The terminal observation is journaled separately from physical teardown, so the source still
receives cleanup at settlement.
`stopped` remains eligible for provider resume; an unavailable status read proves no loss and
does not authorize replacement.
A resumed run replays a committed failed owner result as the same failure rather than as a delivered turn.
Accepted failures keep that status through cancellation races and coordinator recovery.

Runtime retains native events and failure evidence as `execution-evidence`, independently of whether a result was accepted.
Evidence publication does not accept a result, finalize spend, or authorize replacing a retained invocation.
New provider captures belong to the provider and Sandbox Intelligence; the optional Runtime client capture writers have retired.
Historical capture receipt/provenance types, archive verification/materialization, transcript projection, and inspection readers remain supported.
An old input's persisted `workspaceRetention: true` remains an obligation even when the resumed backend has no writer option.
A missing or mismatched host receipt keeps the old source. Accepted work may continue in an isolated new session while its evidence debt remains explicit; an unresolved failed invocation remains pending.
A receipt whose only gap is raw process I/O may permit continuation in the retained environment. Release still destroys for that gap, and for an event-log gap alone (`events_incomplete`). An incomplete native session copy (`nativeStore` not complete, or an `over_bound:` / `store_file_` reason) keeps the source and journals `environment-teardown` with `destroyed: false` and that reason.
The normal child cleanup barrier still runs; explicit cancellation never turns an unverified old source into confirmed teardown.
An old source mutated by a later invocation cannot be reconstructed as historical evidence.
`tests/runtime/retained-capture-resume.test.ts` covers real coordinator loss, direct historical receipt verification and cold native custody.
An accepted submission still gets the bounded grace owned by the deadline policy, and a nested manager's release still waits for its drive and acknowledged end-of-turn work.
Checkpoints are restore points: rotation and release delete them through the exact cleanup acknowledgement, except those of a source whose evidence is incomplete, the newest of a box the release leaves standing, and, with `retainRestorePoint`, the root owner's restore point.
Historical capture forks remain custody obligations until their provider confirms destruction.
A `not_found` answer for a checkpoint request older than the source-owned lookup window no longer keeps the source environment alive.
Recoverable tool failures inside a completed turn do not fail the child.

Terminal success and failure receipts preserve observed usage and explicit completeness flags.
Canonical input totals include cached input, and canonical output totals include reasoning.
Reasoning counters classify output; Runtime does not add them to an inclusive output total.
A reasoning-only observation remains a lower bound, not a complete output measurement.
Repeated cumulative failure and completion receipts do not count the same work twice.
Incomplete receipts stay incomplete through streamed progress, transport failure, and retained results.
Provider cost estimates remain distinct from verified billing receipts.

Provider executors carry reported prompt-cache classes through child settlement and root accounting.
Retained recovery credits each class only for previously unrecorded usage.
Fresh executions can refine earlier token totals when cache classes arrive in a later cumulative receipt.
Duplicate snapshots do not add tokens, and each executor folds its own snapshots before joining the shared pool.
Recovery does not refund historical input already metered without cache classes.
That accounting stays explicitly incomplete, even if a later replay supplies the missing classification.
An absent cache counter remains absent, while a reported zero remains zero.
Sandbox's `effectiveBackend.model` reports a platform binding, not an upstream inference receipt.
The provider executor leaves upstream model identity unknown without response-observed evidence.

Retained dispatch refusals preserve their original HTTP status through driver retry classification.
Deterministic request refusals end the driver; capacity refusals keep the existing pause policy.
A failure after durable dispatch or exact reattachment remains an observation failure, even when its cause carries a client HTTP status.

## Required Invariants

The implementation is complete only when all of these hold:

1. One logical invocation has at most one accepted terminal result.
2. Retried commands do not start duplicate physical work.
3. Provider events may be delivered more than once without duplicating effects.
4. A stale coordinator cannot commit after ownership moves to another process.
5. Every accepted child has a parent, profile reference, budget, provider reference, and output reference.
6. Actual reported spend is never replaced with fabricated zero usage.
7. Cancellation is not terminal until the provider confirms termination or the runtime reports it as uncertain.
8. A coordinator restart does not discard acknowledged questions, steering actions, or accepted outputs.
9. An unauthenticated or cross-run caller cannot invoke coordination actions.
10. Parallel workspace writes cannot silently overwrite one another.

A retained interaction can name an inner adapter provider different from the outer environment provider.
Runtime checks its exact run, environment, session, execution, and interaction coordinates.
The provider checks the inner identity against its durable interaction record before accepting a response.

## Delivery Semantics

Network messages are at least once.

Commands and events require stable identities:

```text
runId
invocationId
commandId
commandSequence
providerEnvironmentId
providerSessionId
providerEventId
coordinatorGeneration
```

The runtime deduplicates commands by `(runId, commandId)`.

The runtime deduplicates provider events by `(invocationId, providerEventId)`.

Provider mutations are emitted from a durable command outbox.

Each mutation carries `(invocationId, coordinatorGeneration, commandSequence)`.

The provider adapter or its session broker rejects any generation below the highest accepted generation and any repeated sequence with different content.

A database ownership claim without this external fencing is insufficient because a partitioned old coordinator may still send a late steer or cancel.

Acceptance is a compare-and-set transition from nonterminal state to one terminal state.

Duplicate terminal events return the recorded result when identical and fail loudly when inconsistent.

## Run Ownership

The durable store must support:

```ts
claimRun(runId, ownerId, ttlMs)
renewRun(runId, ownerId, generation, ttlMs)
append(runId, generation, expectedRevision, events)
read(runId, afterRevision)
releaseRun(runId, ownerId, generation)
```

The exact public storage API may differ.

The required semantics may not.

An expired owner may continue running in memory, but its next durable append must fail.

Its next provider mutation must also fail at the provider adapter or session broker.

The new owner then reconnects to provider sessions recorded before the failure.

## Invocation States

```text
planned
  -> dispatching
  -> running
  -> cancel_requested
  -> completed | failed | cancelled | lost
```

`dispatching` is durable before the external provider call.

The provider creation call uses `invocationId` as its idempotency key.

`running` includes the environment and session references needed for reconnect.

`cancel_requested` means the command was sent but termination is not yet confirmed.

`lost` means the provider can no longer find the environment and no accepted result exists.

The runtime must not rewrite `lost` as successful or retry the effect silently.

## Recovery Procedure

After coordinator restart:

1. acquire run ownership with a higher generation,
2. replay durable run events from the last snapshot,
3. rebuild budget reservations and accepted spend,
4. list nonterminal invocations,
5. reconnect through the recorded provider and environment ids,
6. replay provider events from each recorded event cursor,
7. reconcile any terminal provider status,
8. resume the driver from durable interaction state,
9. start new work only after reconciliation completes.

An independent cleanup process periodically lists provider resources by run and invocation metadata, adopts known resources, and terminates confirmed orphans after the configured retention interval.

The driver cannot be resumed from model context alone.

Its durable state must include the compact task state, actor session references, unread events, and policy position.

## Provider Requirements

The existing `AgentEnvironmentProvider` contract is the physical compute boundary.

Distributed-capable providers must report support for:

- idempotent creation,
- environment lookup,
- session continuation,
- event replay from a cursor,
- cancellation status,
- usage reporting,
- workspace operations when required,
- checkpoint and fork when offered,
- placement metadata.

Distributed steering additionally requires generation fencing for provider mutations.

An adapter without fencing may run one-shot idempotent work, but it cannot claim safe multi-round failover.

Drivers must not depend on unsupported capabilities.

For example, a policy that requires mid-turn steering must reject a provider that only supports one-shot execution.

Provider conformance tests belong in the shared provider test package.

## MCP Security

Remote coordination MCP requires:

- a bearer token scoped to one live run and actor,
- an audience bound to the MCP endpoint,
- expiration and key rotation,
- a maximum request size,
- a request deadline,
- action-level authorization,
- per-run rate and concurrency limits,
- structured audit events,
- a refusal body that names its reason,
- no secrets in tool results or logs.

The default remains loopback-only.
Set `coordination.authentication` to `true` to mint an ephemeral credential.
Credentials have finite leases from the public Sandbox execution-lifetime policy, capped by the root run deadline.
Closing the listener or aborting the scope rejects its credentials immediately.
Every stop aborts the scope: cancellation, the run's deadline, and a lead stopping its child.
A child's own time box is a check-in that keeps the child running, so its credentials outlive the box until the child is stopped.
Set `authentication.ttlMs` to select an explicit lease duration.
Host-bound provider managers renew leases automatically through acknowledged in-place proxy rekey.
A renewal never shortens a lease: the replaced bearer stays valid until its own expiry, because a provider can acknowledge an installation the process presenting the bearer never uses.
A signed bearer of the manager that arrives after its expiry stops the manager, and the run's continuation names the cause, instead of leaving it without coordination tools.
`rotateCredential()` still revokes the previous bearer at once.
Set `coordination.publicUrl` to the caller-owned reachable endpoint or an actor-aware endpoint resolver.
The resolver can return a promise and receives the bound port, run identity, actor identity, and manager signal.
Runtime awaits resolution before admitting the manager, while the listener refuses requests.
Cancellation or the manager deadline stops waiting and closes the listener; resolver failures do the same.
Pass the supplied signal to endpoint provisioning so cancellation can stop that external operation too.
Omit `coordination.port` to allocate a separate port for each concurrent manager.
Runtime does not provision a proxy or tunnel.
Remote public endpoints require HTTPS.

Before provider admission, Runtime checks each configured public endpoint with authenticated `initialize` and `tools/list` requests.
The returned grants must match that manager's exact tool names.
The check takes at most `coordination.requestTimeoutMs`, the listener's own bound on a request, and stops on manager cancellation.
Responses are limited to 1 MiB independently of the incoming request limit, and redirects are refused.
A manager runs the check in its driver loop before each drive admits a harness, until it passes once.
A route that times out, loses its socket, or answers 408, 429 or 5xx is `unavailable` (signal `coordination-unreachable`): the manager pauses and re-enters within its deadline, budget and cancellation.
Any other failure, such as a 4xx, a TLS refusal or another server's answer, ends the manager with a credential-free cause before inference starts; a direct `serveCoordinationMcp` caller gets that failure before the handle exists.
This verifies the operator's public route; it does not establish reachability from the provider's network.
Omitting `coordination.publicUrl` preserves local-only startup without this network check.

Quiescent retained sessions rekey before new dispatch after coordinator restart.
An uncertain active unsigned execution requires exact terminal reconciliation before rekey; unknown status fails closed.
Configure `authentication.signingKeys` to preserve prior-process authority during active recovery.
Keep the public URL, run ID, actor ID, tool grants and verification key stable through acknowledged handover.
A new active key can mint credentials while previous keys verify existing credentials.
Remove a verification key to revoke its credentials across coordinator restarts.
Listener-local `rotateCredential()` revocation does not survive restart.
The file run lock remains the single-owner fence; these credentials do not enable concurrent distributed failover.

Provider managers require `capabilities.create.runtimeAttachments.mcp` and an authenticated public endpoint.
Runtime passes the MCP server through `CreateAgentEnvironmentInput.runtimeAttachments`, preserving the canonical profile.
Public HTTPS FQDN coordination uses a unique stored secret referenced by canonical `proxySecrets` with its env name, secret reference, hosts and bearer presentation; raw bearers never enter create env or public attachments.
The provider secret manager must support create, metadata list, acknowledged update and conditional delete by `updatedAt`; settlement drains renewal before conditional deletion.
Loopback/IP coordination instead uses isolated opencode/codex per-turn secret preparation; no raw bearer enters public session configuration, receipts or journals.
Retained manager recovery uses the original admitted backend input and validates its intent before reconnecting.
Deliberate re-prompts retain the manager's environment and conversation, with a fresh execution and turn identity.
Retrying an interrupted turn retains its original identities and does not create replacement work.
The scope's existing `retainedAtSettlement` policy releases or preserves the environment after all manager turns.
An unconfirmed release remains explicit in the journal and final result.
A release that keeps an environment, for evidence or after a failed delete, first stops the native harness of every unsettled execution inside it through the provider's exact cancellation.
Its `environment-teardown` detail names each stop and records the killed turn's usage as unknown.
An explicitly cancelled worker stops its native harness at cancellation, without waiting for root settlement.

The HTTP adapter bounds request bytes, body and action deadlines, concurrent work, and request rates.
A timed-out action keeps its admission slot until execution settles.
A 504 response does not prove the action had no effects; reuse existing semantic spawn keys when reconciling.
`submit_result` and method node tools do not wait for that deadline: at half the request timeout, and at most 45 s, they return a pending result.
An identical call joins the running action and returns its outcome, so a long completion check still reaches the manager with its verdict and reason.
A separate bounded admission path preserves owner status and cancellation during normal work saturation.
Audit records contain trusted run and actor IDs, known action names, outcome, and HTTP status.
Admission audit failure prevents action execution.

Non-loopback binding without authentication must fail at construction.

Browser access requires an authenticated proxy and origin checks.

## Backpressure

The shared budget limits total work.

Separate limits are still required for:

- live child count,
- provider creation rate,
- queued event count and bytes,
- unread questions,
- per-run blob bytes,
- retry attempts,
- driver turns,
- wall-clock duration.

When a limit is reached, the runtime stops admitting new work and leaves current state inspectable.

It must not drop accepted events silently.

## Workspace Concurrency

Each coding invocation receives an isolated workspace by default.

An accepted result names its base revision and produced revision.

Integration verifies that the base still matches or performs an explicit merge.

Conflicts create a new integration task.

Only the integration owner may update the shared branch.

This supports many agents working in parallel without pretending that arbitrary concurrent file writes are safe.

## Data Retention

The run journal stores compact decisions and references.

Large transcripts, traces, and outputs live in blob storage.

Retention policy must be configurable by data class:

- run decisions,
- model transcripts,
- tool inputs and outputs,
- workspace artifacts,
- knowledge writes,
- secrets and personal data.

A provider workspace receipt retains the attempt manifest in `provenance.attempts`.
Each attempt records its Sidecar execution ID, ordinal, backend session ID, observed native session IDs, process IDs, outcome, and missing reasons.
The Sidecar execution ID joins `sessions[].executionIds`; it differs from the Runtime node execution ID.
Historical complete capture receipts require a uniquely owned attempt inventory.
A receipt derives its singular `nativeSessionId` after archive verification only when the attempt identities agree.
Older receipts without an attempt manifest remain unknown at the attempt level.

Deleting a run must either delete referenced private blobs or record why shared content-addressed blobs remain.

## Explicit Non-Goals

- Do not build a machine scheduler in `agent-runtime`.
- Do not implement a consensus algorithm.
- Do not require exactly-once network delivery.
- Do not allow multiple active coordinators for one run.
- Do not use one shared mutable checkout as the default parallel workspace.
- Do not make every provider pretend it supports live steering or sessions.
- Do not merge agent knowledge state into coordinator state.

## Caller-named resource accounting

`Budget.resources` declares caller-owned names, explicit units, and non-negative safe-integer limits.
`Spend.resources` reports safe-integer amounts and explicit completeness flags in those same units.
Choose units fine enough for the measurement, such as GPU-milliseconds or bytes.
Fractional values and values above `Number.MAX_SAFE_INTEGER` are rejected.
Default worker partitions round each resource allocation down to an integer.
A resource usage event reports an increment; a terminal spend reports the total for the same invocation.
The runtime avoids counting streamed and terminal measurements twice.
Conflicting totals retain the larger subtotal and mark completeness unknown.
An aggregate above `Number.MAX_SAFE_INTEGER` retains that value as a lower bound and marks completeness unknown.
Original child receipts remain in the journal.
Overflow closes enforced admission and settles the affected reservation.

The existing budget pool reserves standard and named channels together before starting a child.
Each child must declare every resource enforced by its parent, with matching units.
`supervise` rejects incompatible `perWorker` resource declarations before invoking its driver.
Known settlement commits measured usage and refunds the unused allocation.
An overrun is committed and recorded on the settlement as `budgetViolation`, naming each overspent channel with its reserved and spent amounts.
It does not change the outcome: a child that completed settles `done` with its output, and later reservations are refused from the reduced balance.
Runtime does not refuse a child budget for being too small. Any budget the pool can reserve is admitted, even one below what a single turn of that profile costs, and no per-harness minimum exists: the cost of a turn depends on the profile's model, prompt, tools and mounted context, not on the harness name.
A child that runs past its budget settles `done` with `budgetViolation` and keeps its output. A keyed child with a retained environment also keeps that environment held: re-spawning the same key with a larger `budget` continues the session in it (`SpawnOpts.continueHeld`, which `spawn_worker` sets when the manager names a budget for a settled key), and the hold ends at the scope's join or its hold ceiling.
`preflightSpawn` sees the profile and task but not the budget, so size `perWorker` and authored budgets from measured runs of the same profile.
A driver's token grant is checked in charged tokens (input − cacheRead + output) after each usage receipt: a node whose committed spend (its own and its settled children's) reaches its grant is stopped through its budget stop. Children's open reservations are held, not spent: a parent they leave without headroom is never cut mid-turn, and its turn ends at its boundary through the budget stop, without a failure. A retained provider run is cancelled at once, so its overrun is at most one receipt; a bridge or non-retained provider turn ends at its turn boundary, and a harness that reports usage only at its turn's end is bounded by that turn.
A node's `spent` is its subtree, which its grant bounds; `ownSpent` is its own work, and the result's `spentSplit` gives the root's own spend and its children's, each node counted once.
Missing or unknown enforced measurements close admission for that dimension.
An omitted measurement becomes unknown, including when an executor terminates or cancellation interrupts reporting.
Only a proven refusal before execution can refund an unmeasured allocation as known zero.

Names, units, amounts, and unknown flags survive journal aggregation and retained execution recovery.
Unknown recovery evidence cannot grant fresh usable capacity.
These are accounting limits: callers must supply trustworthy measurements from their executors.
Standard backends cannot invent measurements for caller-defined resources.
Custom executor receipts or explicit metering must supply those measurements, including the driver's own work.
A caller-owned `ToolLoopChat` can return `resources` with each result, including explicit known-zero measurements.
GPU usage and `boxMinutes` do not convert into named resources automatically.
Estimated box lifetime remains separate evidence and does not become a measured resource receipt.

See the offline [example](../../examples/supervise/named-resources.ts).
The concurrent conservation and durable replay proof is in `tests/kernel/named-resource-budgets.test.ts`.


## Long-running executions

Run duration, transport deadlines, and credential lifetime are separate controls.
The execution clock and cancellation-aware waits use chunked timers, so a duration beyond the host timer range does not become a one-millisecond deadline.
Polling, retry, turn, and shutdown waits retain their caller-selected semantics; expiry and cancellation still stop new work.
A disabled request timeout does not disable the parent execution budget or cancellation.
Finite time bounds must remain representable as safe absolute timestamps.

A CLI worker gets its requested graceful shutdown before escalation. Sending a signal is not proof of process exit; cleanup acknowledges actual termination.
This covers the direct subprocess, not arbitrary descendants that escaped its execution boundary.
Returned output, cleanup status, and accounting remain distinct facts.
Provider dollar totals preserve billed and estimated portions separately, including an unknown remainder when additional observed work has no billing receipt.

These contracts do not make a coordinator immortal or a local file lock a distributed lease.
Use durable storage, retain the exact run's dependency cohort for recovery, and provide a reachable coordination endpoint.
Runtime renews host-bound coordination leases through acknowledged proxy rekey without extending issuer grants or reviving expired sources. The initial root-remaining issuer TTL is preserved across renewal and recovery; environment requests inherit it from stored policy; an omitted root deadline uses the execution owner's maximum. Relative TTL includes issuance delay and second rounding; the absolute root bearer expiry and scope cancellation still stop authority.
A simulated long-clock test proves timer behavior, not months of observed production uptime.
