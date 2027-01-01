# Durability: who owns what

This page maps every durability primitive in the Tangle stack to its owner. It is the inventory for [#1585](https://github.com/tangle-network/agent-runtime/issues/1585). Each row names what the primitive durably owns, who uses it, and whether it is public. Consumers come from an org-wide search of every repository's default branch on 2026-10-06; "none" means no code outside the owning repository imports it.

`readSpawnJournal(runDir, { after, tailBytes, invalid })` from `/durable` or `/kernel` reads
committed records with owning roots and expands grouped envelopes internally. Persist its
cursor unchanged for incremental reads. An initial byte window keeps the opening record
and complete tail records; `truncated` reports omitted middle history. With a cursor, the
byte budget pages appended records. A crossing record can exceed the budget.
`remainingBytes` includes an incomplete final write; replacement, truncation or sampled
boundary changes reset the cursor. A missing journal is an empty page with no cursor.
Historical kindless `{root,event}` envelopes remain readable. Corrupt committed rows fail
by default. Read-only projections can choose `invalid: 'skip'`; malformed JSON, UTF-8 or
envelopes then advance the physical cursor without yielding any part of an invalid group.
This neither repairs stored bytes nor relaxes execution replay and append validation.

`readRunState(runDir)` composes Runtime's settlement, failure, parking, cancellation,
lock and journal readers. Settlement outranks cancellation, then parking, then verified
holder liveness. An unheld run with evidence is down; an unverified older or remote
holder leaves `phase` and `holderLive` absent. No Runtime evidence returns `undefined`.
`runId` names the run they describe.
`failureCode` requires a persisted typed root diagnosis; messages supply no code.
`lastActivityAt` uses explicit observed timestamps, never mtimes. These advisory reads
are not ownership claims or transactional snapshots. Launch, check and trace states
belong to the consumer.

## The model

`runEvidence(runDir)` reads bounded node evidence through `projectPursuit`.
Its token counters include the node's own inference and everything its team used, settled or not.
A subtotal that is only a floor carries `tokensKnown: false`: a count is missing, or the node or one below it has not settled.
Absent usage stays absent, and measured zero stays zero.
Fresh-input counts and cache-breakdown completeness follow the same canonical token accounting.
Nested nodes overlap, so read a run's total with `pursuitRunTotals(pursuit, runId)` and the root's `runId`.
Its `totals.inclusive` counts the run once over all its attempts, and `totals.exclusiveByNode` holds every node's own share at any depth.
In `pursuit.runs`, the rows with the root's `runId` are its attempts. A failed run that was retried, or a settled one that was reopened, has several, and its total is their sum.
Every other row is a nested lead's tree. It restates part of the root's rows, so do not add it.

`readSettleRecord(runDir, { recount: true })` answers with the spend summed again from the run's journal.
Use it for a record written before 7.0.0. Its `spentTotal` can hold a worker's whole budget in tokens, dollars and iterations as if it were used, and neither the record nor the journal names the version that wrote it.
If the journal was cut after the run settled, the count is a floor: it says `tokensKnown: false`, and `spendGaps` names each node that is gone, or the root when its turns are.
A record without `spentSplit` whose total was already a floor cannot show that a root turn is gone.

Durable work breaks into six separate questions. Each has one owner.

| Question | Owner | Primitive |
|---|---|---|
| **Accepted work.** Which run, turn or operation was accepted, and under which identity? | Runtime for supervised runs and retained provider runs. Agent App for chat turns. Platform for workflow runs. | Spawn journal and run context; retained-run admissions; Agent App turn store; workflow run claims |
| **Harness continuation.** How does the same harness and model continue? | The harness's native session, reached through the Sidecar or provider adapter | Claude Code `nativeSessionId`, Codex `threadId`, OpenCode and Pi sessions through the CLI provider base |
| **Execution recovery.** Is the original execution still running, finished, or gone? | Runtime for provider runs. Agent App for chat-turn completion receipts. | `recoverRetainedRun`, `reconnectRetainedRun`, `readCompletedSandboxTurn` |
| **Workspace recovery.** What is left: a live process, a native session, local files, a confirmed snapshot, or nothing? | Orchestrator and host agent | Durable project store, snapshots, host recovery; Agent App's recovery manager only decides what to offer the user |
| **External effects.** Which side effects already happened? | The effect boundary | Spawn keys and keyed tools in Runtime; `hub_exec_idempotency` in the Hub; `workflow_agent_operations` in Platform |
| **Placement.** Which compute runs it? | Orchestrator for hosts. Runtime's `selectProviderPlacement` for providers. | Independent of harness and model identity |

## Inventory

### Runtime (`@tangle-network/agent-runtime`)

| Primitive | Class | Public | Status | Consumers | Durably owns |
|---|---|---|---|---|---|
| `supervise` / `runGraph` with `runDir` (`createFileRunContext`: `FileSpawnJournal`, `FileResultBlobStore`, `FileCoordinationLog`) | orchestration journal | `/kernel` | production | discovery-lab, discovery, agent-eval, supervisor-lab, traces, blueprint-agent | A run directory's committed child settlements, keyed assignments, waits with their original deadlines, measured spend, and coordination messages |
| `createFencedSqlRunContext` over `openSqlRunStore` | ownership and fencing, orchestration journal | `/kernel` | production | discovery-lab | One live owner per run in shared SQL. A generation-fenced head row, hash-chained records, takeover after lease expiry, and rejection of stale writes |
| `SpawnJournal`, `InMemorySpawnJournal`, `replaySpawnTree`, `loadSpawnForest` | orchestration journal, observation | `/kernel` | production | Platform workflow engine (event and blob types), agent-sdk, physim, redteam, discovery-lab | The spawn-tree event shape every durable run context writes |
| `startRetainedRun`, `recoverRetainedRun`, `reconnectRetainedRun`, `startRetainedRunInEnvironment` | accepted-work state, execution recovery | `/kernel` | production | braid, agent-sdk, discovery-lab | The admission records (`intent`, then `environment`, then `dispatched`) that make a detached provider run reattachable without minting new identity |
| `startRetainedInteractiveRun`, `recoverRetainedInteractiveRun`, `reconnectRetainedInteractiveRun`, `claimRetainedInteractiveControl` | native harness session (process) | `/kernel` | production | braid | The exact interactive process reference and its control claim |
| `retainHarnessTranscript`, `captureHarnessTranscript` | native session evidence | `/kernel` | production | discovery, discovery-lab | Captured native transcripts. They are evidence, not resume state |
| `traceRoot` on the record that cites an `outRef`; `TraceRootArtifact`, `TRACE_ROOT_SCHEMA` | evidence integrity | `/kernel` | production | none yet | A Merkle root over the events one output archived, plus a summary leaf of the event count and tool calls by name, with a random salt per leaf. The artifact sits in the result blob store beside the output. Salts make the root impossible to recompute, so recovery copies the recorded receipt and never derives one. An output with no event array has no root, and a record without one is unproven. One event array has one root per node: evidence that stores a committed turn again carries none, and a record that copies a receipt repeats its `ref`. A reader building a run root takes one leaf per distinct `ref`, at its first record in journal append order; `seq` does not order them, because a node's records can share one |
| `openDerivationLedger` over `createSqliteDerivationStore` or `createPostgresDerivationStore` | accepted-work state, ownership and fencing, lineage | `/durable` | production | `runGraph` derive nodes | One published result per content-addressed key across every run and process: the fenced claim, the attempt count, a sticky input failure, the outputs made visible by the publish, the record of what computed it, and the input edges lineage walks. See [content-addressed derivations](#content-addressed-derivations) |
| `supervisePursuit`, `superviseGraphPursuit`, `acquireRunDirectoryLock`, `readSettleRecord`, `readFailureRecord` | ownership, accepted-work terminal record | `/durable` | production (operator) | discovery-lab, discovery | One live owner per run directory, plus `result.json` or `failure.json`. `supervisePursuit`'s `reopen` archives a settled `result.json` to `settles/<n>.json` and resumes the same run id. `superviseGraphPursuit` gives a `runGraph` run the same lock, records and resume |
| `FileObserverJournal`, `projectPursuit` | observation and read model | `/durable` | production | discovery-lab, Intelligence API (projection types) | Third-person history of one execution. The projection is rebuildable and owns no coordination |
| `handleChatTurn`, `deriveExecutionId` | stream framing, accepted-work identity | `/durable` | production | Agent App; GTM and Insurance call `deriveExecutionId`; most chat products import the `ChatStreamEvent` type | No storage. One stable execution id per `(project, session, turnIndex)`, composed by Agent App's turn route |
| `runConversation` | none | root | production, in-process | none | Nothing. The conversation journal was deleted (see the ledger below) |

`/durable` holds the chat turn envelope and the records of one supervised run directory. It does not own execution recovery: that lives in `/kernel`.

### Runtime-owned file persistence

Each `acquireRunDirectoryLock` advances the durable `supervise.generation` counter. The returned
lock's `run` binds work to that immutable generation; both pursuit entrypoints apply it around
their whole execution. Spawn, observer and blob stores capture that claim at construction or
first write so callbacks from an unrelated event emitter cannot shed their ownership.
The committed-JSONL and durable-file writers check the generation and lock inode while holding
the same crash-recoverable mutation lock used by acquisition and release. A stale claim cannot
truncate a torn journal tail, append evidence, publish a blob or replace a run record. Payload
formats and content-addressed artifact bytes stay unchanged. Standalone stores without a claim
keep their existing caller-owned single-writer contract; use `lock.run` when owning a directory.

Eval's `lockHolderVerdict` remains the sole dead-owner decision for both the directory claim and
its mutation lock. It cannot see a process of another container or host, also when that one shares
this kernel: a new container has its own host name and process ids, and silence is no proof, since a
paused container goes on later. Such a lock stays held, and the refusal names the holder's host.
Remove `supervise.lock` once whoever ran that container confirms that it ended. If it did not, its
next durable write is refused, because the file no longer names it; a model or provider call that
it makes is not. `runDirectoryHolderIsLive` remains advisory for listing; taking ownership or
writing never relies on its unlocked result. Legacy unowned `supervise.lock.guard` directories
still require inspection rather than guessing whether an old writer is active.
`tests/durability/file-generation-fence.test.ts` covers live-process takeover after release,
stale store callbacks, and reclaiming both a killed holder and its in-flight mutation claim.

An explicit reopen rebinds the last subscription account unless its segment exhausted that account.
The new segment uses ordinary environment recovery; a retired native home is never evidence of a
continued session or restored files. Only a different account on the same native home needs a grant.

Durable `supervise`, `supervisePursuit` and `runGraph` callers (a `runDir` or a SQL `runContext`)
with an existing keeper can opt into `parking: {}`. `RunParkingPolicy.afterMs` changes the idle
threshold; its default belongs to the Runtime implementation. A run may park when every live node
only waits: the root on a retry/stop pause or its deadline, and any node, children included, on a
subscription seat reset at least `SEAT_PARK_MIN_MS` (5 min) away. The root counts as waiting
only in its own pause, or while it awaits its workers' events with no settlement handling
(analysts, maps, route gates), tool receipt or lead message of its own in flight. A root with a
model call or outside request open keeps its coordinator, and a park ends the root's event wait. It also needs no unconfirmed
child cleanup, except the environment of a finished worker. The run gives those back before it parks,
also one that its manager could still have called back, and waits for that no longer than for the wait
itself; when one stays, the process that wakes the run asks again. It needs no uncertain retained
invocation, and no pending coordination effects or unread
authority. Committed child settlement notifications remain replayable. Active work keeps its
coordinator. This deliberately does not suspend working children or move workflow timers into
Runtime. A seat-waiting child unwinds in place: the park seals the run's writes first, so the
child settles nothing and its resume finds it in the same journaled seat wait.

Parking appends one nonterminal `run-parked` journal event with `reason`, `since`, and `wakeAt`,
then, with a `runDir`, writes the bounded `parking.json` projection through the durable file
writer; a SQL run's journal event is its only record. The caller
receives `RunParkedError` with `runId` and `parking`, catches it, and lets its process exit.
`supervisePursuit` releases the directory lock and writes neither `failure.json` nor `result.json`
for this outcome. No parking timer or watcher survives the call.

The caller's existing keeper reads `readRunParking(runDir)` from `/durable`, defers ordinary
resume until `wakeAt`, and invokes its existing resume path with the same directory, run id,
profile, task, and budget. The helper reads only the small projection, not the whole journal.
An early normal entry returns the same parked outcome without another model turn. A due entry
checks the journal first, marks the projection resuming, restores committed work and the original
absolute deadline, and rechecks the original seat chain. An already-recorded cancellation still
settles normally. Callers must handle this outcome before enabling parking; omitting the option
retains their existing in-process waits.

Spawn, observer, coordination, and corpus stores share the committed-JSONL writer for torn-tail
recovery, complete writes, and fsync before acknowledgement. Each store still owns its validation,
append ordering, and failure policy. The root stream retains its distinct per-attempt fsync boundary.
The file spawn journal publishes initialization events as one committed JSONL group through
`appendEvents`, while retaining reads of historical single-event records. A torn group exposes
none of its events. This lets recovery adopt a journaled child with its exact input even when
the coordinator died before its first provider admission, without minting a replacement key.

Graph and profile run registries keep keyed JSONL snapshots, with replacements ordered newest last.
They share Corpus's canonical-path cross-process file lock and the existing durable atomic file writer.
Readers stream a fixed committed snapshot; missing files mean an empty registry, while committed
corruption and other I/O failures propagate. Registry updates remain linear in the number of distinct
run keys, and repeated updates do not create a revision archive or an additional state index.
Revision artifacts are published before the run snapshot; these two files are not one transaction.
A failed record update can leave an unreferenced revision, as before.

### Sandbox: Orchestrator, Sidecar and host agent (`agent-container`)

| Primitive | Class | Public | Status | Durably owns |
|---|---|---|---|---|
| Orchestrator durable project store | workspace identity | internal | production | Named project and instance identity across host replacement |
| Snapshots: snapshot service, S3/restic on the host agent, reclaim holds | workspace snapshot | through the Sandbox SDK | production | Confirmed workspace snapshots and their restore sources |
| Host recovery controller, stale-host recovery | placement, fencing | internal | production; the retirement fence on a create admitted before the drain is proven against real Redis (`retirement-admission-fence.test.ts`) | Fences a dead host before the sandbox is rebuilt elsewhere |
| Sidecar sessions and message admission (`messageExecutionId`) | native harness session, stream replay | through the Sandbox SDK | production | Session event buffer (replay from `since: '0'`) and execution ids such as `plan-followup-sha256(session\0turn)` |
| Run-session loss store | observation | internal | production | Captures the platform gave up on, delivered to Intelligence as a loss seal |
| `sdk-session-persistence`, `sdk-provider-cli-base` | native harness session | ADC packages | production | Session and message storage for CLI providers that have none |
| Durable plans (`durable_plans`, `durable_plan_followups`) | accepted-work state | Sandbox API through the SDK | production | Plan lifecycle and the follow-up turn `plan:<id>:revision:<n>:<outcome>` |

### Platform Workflows and Hub (`products/platform/api`)

| Primitive | Class | Status | Durably owns |
|---|---|---|---|
| Workflow engine durability (`workflow_engine_trees`, `workflow_engine_journal`, `workflow_engine_blobs`, `workflow_runs` claim epoch) | orchestration journal, ownership | production | One current cursor checkpoint per run, fenced by its claim epoch. It composes Runtime's `SpawnEvent` and `ResultBlobStore` instead of a second journal format |
| `workflow_agent_operations` | effect ledger | production | One row per `(run, action, operation key)` with a request digest and commit time |
| `hub_exec_idempotency` | effect idempotency | production | One leased, request-hashed result per Hub execution idempotency key |
| Hub line outbox ([products/platform/api/src/lib/lines/outbox.ts](https://github.com/tangle-network/agent-container/blob/main/products/platform/api/src/lib/lines/outbox.ts)) | effect outbox | production | One message per line and idempotency key, with reminder consent, quiet hours and STOP. A send that lost its result is `uncertain` and is replayed under the same key; a definitive 4xx drops it |
| Workflow suspensions (`wait.event`, `wait.timer`, `workflow.run`, decisions) | durable wait and timer | production | The only sleeping wait since #1622. A delivery wakes one parked run, and a concurrent duplicate falls through unconsumed |

### Agent App (`@tangle-network/agent-app`)

| Primitive | Class | Public | Consumers | Durably owns |
|---|---|---|---|---|
| `TurnEventStore` (D1, Durable Object and memory stores), `createBufferedTurnTap`, `replayTurnEvents` | stream replay | `/stream`, `/turn-stream` | every chat product | Turn events and turn status |
| Running-turn lease (`listRunning`) and turn lock (`createDurableTurnLock`, `reconcileStaleTurnLock`) | ownership | `/stream`, `/turn-stream`, `/chat-routes` | GTM, Tax, Legal, Creative, Physim | One running turn per scope and lock, released only by its holder or a proven-terminal probe |
| `runDetachedTurn` and the Cloudflare detached-turn workflow tick | accepted-work state, recovery | `/chat-routes`, `/preset-cloudflare` | GTM, Relationships, Workcomp | Crash-safe projection of one detached turn. `TurnEventStore.resetEvents` clears a crashed buffer before a re-stream |
| Assistant draft row (`assistant:<turnId>`) | accepted-work result | `/chat-routes` | products | The persisted assistant message for one turn |
| `readCompletedSandboxTurn`, `observeNativeCompletion` | execution recovery | `/chat-routes` | GTM, Agent App | The exact completed turn receipt, validated against turn and session identity |
| Interactions contract, route and sidecar | accepted-work state | `/interactions` | GTM, Tax, Legal, Creative | Durable interaction answers |
| Plan follow-up attach (`planFollowUpExecutionId`, `resolvePlanFollowUpRequest`, `streamPlanFollowUpEvents`, `createD1PlanFollowUpGate`) | accepted-work claim, stream replay | `/chat-routes` | GTM, Tax, Legal, Creative | One leased claim per follow-up execution, plus a replay of that exact execution |
| Workspace sandbox recovery manager | workspace recovery decision | `/sandbox` | products | Nothing itself. It decides replace or decline from snapshot freshness; the Orchestrator owns the snapshot |

`agent-app-peer-check` fails product source that writes `turn_status` or `turn_events`, opens its own `box.session(id).events(...)` replay, or mints a `plan-followup-` id.

### Provider adapters

| Primitive | Class | Owner | Durably owns |
|---|---|---|---|
| `agent-provider-tangle`: workspace recovery and retained control | workspace recovery, native session | agent-sdk | Checkpoint lookup and retained Tangle sessions, reached through Runtime's retained-run API |
| `agent-provider-cli-bridge` | native harness session | agent-sdk | CLI-bridge sessions; resume maps to the CLI's own flag (`claude --resume`, `opencode -s`) |
| Braid runtime adapters | composition | braid | Nothing new. They call `startRetainedRun`, `recoverRetainedRun` and the interactive equivalents |

## Product effect stores (audit, 2026-10-06)

A product keeps a store only for what the platform cannot know: when to send, who consented, and whether the domain still allows it. Each effect itself goes through a platform owner under one key.

| Product | Store | What only the product knows | Effect site and key | Decision |
|---|---|---|---|---|
| Hospitality | `outbox` (staff, guest, lead), `guest_revocation`, `lead_revocation` | The send time; shadow or live delivery; guest consent; whether a practitioner session is still requested; encrypted guest bodies | Hub line `send` with `idempotencyKey` = outbox id. A 4xx is `failed`. A lost transport response is `uncertain`, and so is a `sending` row older than ten minutes. Neither is resent | Keep. Hub's line outbox owns transport, quiet hours and STOP, but it cannot re-check the domain at send time. Its proactive-send consent is the recipient's `REMINDERS ON` reply, not guest registration, so moving the schedule there would change who consented |
| GTM | `billing_deduction_outbox` | The deduction owed for a chat turn | Platform `POST /v1/billing/deduct`, idempotent by `referenceId` = `chat:turn:<turnId>`. A retry re-posts the deduct and never re-runs the turn | Keep. It is the only copy, and no other product defers a deduction |
| GTM | `post.idempotency_key` | The post's draft, approval and send lifecycle | Hub tool execution keyed `post:<id>:attempt:<n>`. Protected Hub tools are keyed `<executionId>:<operationId>` | Keep. The Hub idempotency ledger already owns the effect |
| Builder | `assistant_product_outbound`, `assistant_message_turn` | Nothing since builder#496 | Hub lines | Done in builder#496, which deleted Builder's messaging engine. The tables remain as history, and dropping them would delete records |
| Super | `channel-outbox` in its own store | A local single-owner app's channel queue, keyed by binding and run | The channel providers directly | Keep. Super runs outside the platform |
| Tuner | `tuner_action_claims` | Request deduplication and spend caps for paid actions it receives | Its own API | Keep. It deduplicates incoming requests and is not an outbound effect |

## Recovery outcomes

| API | Outcome | Meaning |
|---|---|---|
| `recoverRetainedRun` | `recovered`, `via: 'reattached'` | The provider self-identified the original session with the exact recorded coordinates |
| | `recovered`, `via: 'resumed'` | A pre-create intent was replayed through the exact, idempotent create and dispatch. The handle controls the admitted run, whether or not the crashed process had dispatched it |
| | `not_found` | The environment is gone. Nothing remains to destroy |
| | `unverifiable` | Uncertain. Keep the environment and never destroy it on this outcome |
| `recoverRetainedInteractiveRun` | handle | Resumed through the exact start request |
| | `null` | The environment is gone |
| `RetainedRunHandle.cancel` | `cancel_requested`, `cancelled`, `not_live`, `unknown` | `cancel_requested` is not a confirmed stop |
| `supervise` resume (`ResumedWork.keys`) | `completed`, `down` | Settled. The journal replays the settlement |
| | `in-doubt` | Uncertain. A keyed replacement is refused until the original execution is recovered |
| `supervise` resume with `segment` | same run, new root segment | The recorded identity, coordination owner and settled children carry over; the root runs on the segment's provider, model, reasoning effort and harness, and the journal gains one `root-segment` record with the time, reason and caller stack whenever the segment differs from the last one. A harness change starts a new native session. A different task or any other profile change is refused |
| `supervise` resume of a run an earlier process drove | re-entered | The journal gains one `root-reentered` record with the workers that were open (`live`) and those this process re-placed (`replaced`); the root's first drive names each open worker and says whether it is attached again, may still run unattached, or ended with that process (`ResumedWork.reentered`), and no drive that began before the root streamed a model event in this process counts toward `maxBarren` |
| Keyed `Scope.spawn` after resume (`SpawnPrior.state`) | `completed` | Settled. Nothing new is spawned |
| | `retried` | The prior attempt settled `down`, was proven never dispatched, or died with the process for inline executors. It re-runs under the same key |
| | `recovered` | Recovered. The first spawn of a key whose live child this resume recovered returns that child; nothing new is spawned, and a second spawn of the key is `duplicate-key` |
| `recoverExecutor` on resume | adopts the executor | Reattached. The interrupted child continues in its original session |
| `runDetachedTurn` (Agent App) | cached result | Settled server-side while the worker was gone |
| | re-stream | Not finished. The buffer is reset first |
| `createD1PlanFollowUpGate` | `admitted`, `in_flight`, `completed`; settlement `lease_lost` | A stale holder cannot overwrite a newer claim |
| Platform workflow crash resume | resumed, or refused | A settled action never re-runs. A notify or Hub write that was in flight at the crash refuses, because it may already have taken effect |
| Tangle provider reconnect after a host loss | `down` | The box is restored from its confirmed snapshot. An execution that was running settles `down` on its original id and is not dispatched again |

A new root segment does not authorize replacing an uncertain retained invocation. Its committed
intent still requires the original request material; repeated replay refusals and an environment
admission alone prove neither absence nor a stopped native execution. When that material cannot
be replayed, the invocation stays pending until exact provider evidence resolves it. A new model
or harness may run after that boundary; recording `root-segment` alone does not prove it ran.

## Acceptance answers

**What makes accepted work durable?** A record written before the work becomes visible:
- a supervised run's `spawned` event in its spawn journal;
- a retained provider run's `intent`, then `environment`, then `dispatched` admission;
- a chat turn's `turn_status` row and buffered events in Agent App;
- a workflow run's claim and checkpoint in Platform.

Each record keeps the original identity, so recovery never mints a replacement. A supervised retained invocation preserves its environment after dispatch failure and replays its validated original intent directly when only an environment admission exists. It does not require a selected backend before replay. A lost dispatch reply uses the same environment, session, execution and turn keys; a dispatched admission still reconnects only its exact control reference.

Native managers drain their existing durable-control observer after each harness turn, before choosing the next wake or continuation pause. The turn-end pass admits a steer addressed to the root's own inbox — the one destination still live between turns — even while a worker steer waits for durable capture, so an accepted root steer reaches the next turn without joining that worker delivery, and it reconciles the controls live polls already applied. It never applies a control first seen at the boundary (the live timer owns that while the run continues; close expires it `not_live` once the run ends), so an already-finished worker is never retroactively terminated, and it never awaits a worker delivery still in flight. A parking handoff has sealed admission and skips this turn-end pass.

**What survives a process crash?** Everything in those records. On restart, `supervise` with the same `runDir` or run context replays:
- committed settlements and keyed assignments;
- budgets and deadlines, measured from each node's original `spawned` record;
- measured spend and coordination messages.

A retained provider run reattaches through `reconnectRetainedRun`. A chat turn resumes from Agent App's buffer and completion receipt. Work that was in flight is `in-doubt` until it is reattached or proven never dispatched.

A deadline that passed while no supervisor ran does not discard finished work. When the run resumes, or a recovered worker reaches its deadline, Runtime asks the provider once whether that exact execution ended by itself (`Executor.executionEnded`):
- It ended: Runtime reads the result back, checks it and records it once. `finished-result-read-seconds` limits the read, and the worker starts no new turn.
- It still runs, or was stopped: the deadline stops the worker, as before.
- The provider cannot say, or the result cannot be read in time: the worker settles at its deadline, and its reason says the provider may hold a finished result that was not read back.

A cancellation never waits for this: it stops the worker before the deadline, and it ends a read that is under way. It covers a recovered worker that runs as one provider execution with no Runtime tools of its own. A worker that is told at its time box and then goes silent (`deadlineCheckIn`) is asked about in the same way when that silence stops it. A worker that holds a Runtime tool (`submit_result`, `report_blocked`, `stop`), declares execution seats or manages others has a driver of its own: its deadline still stops it without asking while a supervisor runs, and so does the root's own turn.

When the run's own deadline passed while no supervisor ran, the resumed run opens one read window for its whole tree, `finished-result-read-seconds` long from the moment it resumes. In it the root and its managers read back their own last turn when its dispatch was recorded, and the results of the workers below them, and then judge what they have. Nothing new starts: a new turn, a new worker, and a recorded turn whose dispatch was never confirmed are all refused. A turn of the root or of a manager that still runs is reattached and can go on spending until the window ends, which stops it. A caller's own root code runs in the window too, with every spawn refused, and no analyst lens starts. The finalizer, the completion check and `judgeWorker` still run, and may call a model of their own. Each resume after the deadline opens a new window while such a turn is unread. The recorded budget and deadline do not change, and a winning run names its passed deadline in `resultAfterDeadline`. A manager with an earlier time box of its own gets no window: it is stopped before its workers are asked.

Where Runtime does not read a result, the settlement still says that the provider may hold a finished result. It names each node whose last turn an earlier process may have sent and whose result nobody recorded: a stopped manager or worker in its `reason`, for itself and everything below it, and the run in `finalCheckError` when the deadline ended it. This holds only when the deadline had passed before the run, or that manager, could go on with the turn. A turn that the resumed process sent, or watched until a later deadline, is not named.

A supervised manager's turn that stays pending is resolved, not retried until the run ends:
- A capacity refusal before dispatch, such as a subscription credential owner with no account room, was refused before it ran. The driver pauses as for any capacity refusal, bounded only by the deadline, the budget and cancellation, and time paused does not count toward `driverRetry.transientOutageMs`. With `driverRetry.pauseRootStops`, a spent budget pauses the root too, with `replacesStop: 'budget-exhausted'`, while a live reservation could still refund it; a spent token or known resource channel with nothing reserved settles `budget-exhausted` at once.
- agent-provider-tangle's credential command (`acct sandbox resolve`) failing with an exit code before any dispatch ran nothing. The driver pauses the same way with `unavailableSignal: 'credential-unavailable'`, the command's `exitCode` and `resumeAt`, and the attempt never counts toward `pending-unresolved`.
- A turn the provider answered but could not resolve can be abandoned only after the provider confirms its exact native execution was cancelled or is no longer live. Runtime journals `execution-abandoned` with `outcome: 'stopped'`, then permits a new invocation. Without a dispatch reference or confirmed stop, the original input, task and admissions remain recoverable under the same identity. An HTTP 408 create timeout, including one wrapping a 503 capacity failure, does not prove non-admission. Loss of an earlier accepted turn's environment cannot close a newer create intent; only loss of that invocation's own admitted target can do so.
- A create key the provider confirms spent, whose driver may not try again, is journaled as `execution-abandoned` with `final` before the driver's own stop record. `final` holds the stop and the provider's refusal, so a supervisor that takes over settles the same way and creates nothing. A supervisor killed before that row is durable sends the same key once more, which the provider refuses without making a second box. A nested manager whose tree still holds work in doubt, such as an earlier turn's execution, stays open for recovery: its row has no `final`, and the supervisor that takes over continues it under a new key. On the run's root, a recorded operator reopen starts a new invocation.
- A definitive typed credential refusal before dispatch is terminal, including an intent-only nested manager. A later environment or dispatch admission, accepted output, or unfinished child still requires its original recovery; intent alone does not turn the refusal into pending execution.
- A lost transport waits for the provider inside the outage window, because the original may still be running.
- With `driverRetry.pauseRootStops`, a root whose pending invocation cannot be resolved pauses with `replacesStop: 'pending-unresolved'` on its `paused` row instead of ending the run, and waits for a steer, the next rung of its ladder or a cancel.

Identity retention applies prospectively to invocations that have not already been abandoned. Historical `outcome: 'uncertain'` abandonment records remain readable and closed, including permission for a later invocation on resume. Already-abandoned identities require separate reconciliation; the new guard does not establish their native disposition. Evidence-debt transitions retain their existing semantics.

An accepted manager turn whose workspace capture fails is evidence debt, not a failure. The node journals one `evidence-pending` row per source, with the error and `since`, keeps the source environment unmutated, and continues in a new environment; the supervisor never exits for it. While the supervisor lives, the owner retries the capture on backoff (`EVIDENCE_RETRY_BACKOFF_MS` in `src/runtime/supervise/retained-owner-evidence.ts`, measured on the run's clock), and the release tries once more. A receipt that lands pays the debt and lets the release destroy the source. A source still owed at release is kept and named in the settled result's `teardownUnconfirmed[].kept` with `keptFor: 'evidence'`, for the caller's salvage.

A settled run's other unconfirmed environments are finished by `reconcileUnconfirmedTeardowns`, exported from `/durable`. It reads each provider id on the settle record, deletes only an environment the provider still holds, and returns the confirmed, deleted, and unknown sets. An absent environment whose row has `stopUnproven` is unknown: nothing proves that its agent stopped. A live directory lock or a missing settle record refuses the call. Kept environments stay unread.

**What survives a host crash?** Sandbox owns this:
- Project identity survives, through the durable project store.
- Workspaces come back from a confirmed snapshot.
- The dead host is fenced before the sandbox is rebuilt.

Runtime's file run context survives only if its directory does. The fenced SQL context survives any single coordinator host: another process takes over after the lease expires. A create admitted before a host's drain blocks that host's deletion until the create releases its reservation. agent-container `retirement-admission-fence.test.ts` proves this against real Redis.

**What is a native harness session versus a transcript?** A native session is the harness's own resumable conversation: Claude's session id, Codex's thread id, an OpenCode session. Continuing it keeps the model's context. A transcript is a captured copy of that conversation, kept as evidence. Runtime never replays a transcript into a different harness to fake continuation.

**What makes a workspace recoverable?** The Orchestrator distinguishes five states, from best to worst:
1. a live process;
2. a native session on a live box;
3. local workspace files;
4. a confirmed snapshot;
5. a fresh rebuild.

Agent App's recovery manager shows the user which of these is available. It does not take snapshots.

**Who owns timers and events?** Platform Workflows. Provider events, schedules, webhooks and timers park a run in the suspension store, outside customer compute, and wake that exact run. Its actions keep their `wf_<run>_a<step>` keys. Runtime has no general workflow timer API since #1622. Idle root execution waits can hand off to the caller's existing keeper through `parking`, as described above. Inside a live supervised run, a manager waits by ending its turn, and Runtime starts its next turn when its workers report. That wait lasts only as long as its coordinator. A resumed coordinator rebuilds it from the journal.

**How are external effects made retry-safe?** One effect key goes from admission to the effect site, and every retry and recovery keeps it:
- `SpawnOpts.key` and keyed tools in Runtime;
- the Hub's execution idempotency rows;
- Platform's workflow operation keys, `wf_<run>_a<step>`, used by `integration.invoke`, `line.send` and `notify` alike;
- the provider's own idempotency key where one exists.

An effect without provider idempotency is reconciled, not assumed exactly-once. A lost acknowledgement leaves an explicit uncertain state:
- Where the provider honours the key, the owner replays under it. An `uncertain` Hub line send is retried with the same key.
- Where it does not, the owner refuses to repeat the effect. This covers a Hub write or a notify in flight at a crash, an `uncertain` product outbox row, and an `in-doubt` Runtime spawn.

A notify retry repeats only the POST, under the same `Idempotency-Key`. It never re-runs the agent action before it. The product stores that remain are listed above.

**How do Pi, Claude and Codex differ?** In native session identity and resume. Claude Code resumes a session id, Codex resumes a thread id, and OpenCode and Pi resume through the CLI provider base and session persistence. The cross-harness recovery matrix, with receipts from the real CLIs, is in the agent-container harness-conformance README. Pi Durable is not covered: it has no adapter, and it must not silently replace `pi`.

**Which substrate runs it, and can that change?** The Orchestrator places sandboxes on hosts. Runtime's provider placement picks the provider environment. Placement can change only at admission or at a supported checkpoint, and never by migrating a live process. The admitted harness and model stay the same.

## One durable path for `supervise`

Use `runDir` for a file-backed run, or `runContext: await createFencedSqlRunContext(...)` for shared SQL. `runDir` is shorthand for `createFileRunContext(runDir)`.

The SQL context keeps three tables under its `tablePrefix`: `<prefix>_heads`, `<prefix>_records` and `<prefix>_blobs`.
A result blob whose JSON text exceeds 64 Ki characters is written to `<prefix>_blobs` as rows of at most 128 Ki UTF-16 code units (384 KiB of UTF-8), one INSERT each, keyed by run, text sha256 and starting offset; its run record holds only `{ ref, stored: { digest, length } }`.
Load and projection never parse a blob that size: a read fetches its rows, checks the digest, parses the text in time slices and checks the content address.
Inline blob records written before this layout still load; one larger than 64 Ki characters is kept as text and parsed the same way when read.
A deployment that creates its own tables instead of running Runtime's `CREATE TABLE IF NOT EXISTS` must add `<prefix>_blobs (run_id TEXT, digest TEXT, char_start INTEGER, data TEXT, PRIMARY KEY (run_id, digest, char_start))` and delete its rows with the run.

Passing `journal`, `blobs` and `resume` directly is an advanced test seam, not a second recommended path. No consumer outside Runtime uses it.

## Flow graph resume

A flow graph (an `AgentGraph` with `entry`) has no brain to re-drive it after a restart. Runtime's route walker replays it from its spawn journal: the restarted manager walks the graph again from its entries, under the same keys.

Every spawn the walker or a map starts is keyed:

| Spawn | Key |
|---|---|
| Entry | `route:entry:<node>` |
| Routes edge | `route:<edge id>#<traversal>`, plus `:<node>` for each node of a fork |
| Map item | `map:<edge id>#<expansion>:<index>` |
| Map join | `map:<edge id>#<expansion>:join` |

`expansion` is the source node's 1-based done-settle count. A settle a prior process committed keeps its number, so a replay re-derives the keys that process journaled.

Map keys apply to every graph with a `maps` edge, root-driven graphs included. A root-driven graph replays no prior settle, so a new expansion there numbers past every prior settle of its source and every journaled expansion of its edges.

Each keyed spawn resolves in one of four ways:
- **Committed.** The key's done settlement is on disk. Nothing runs. Admission returns `resumed: 'completed'`, and the walker runs the journaled result through the live settle path at its place in the replay: route matching, the map member, map expansion and gates. No settlement drain ever carries a resumed settlement, so the walker never waits for one. Each worker passes the settle hooks once.
- **Retried.** The prior attempt is proven dead (an `inline` runtime, or a terminal down receipt). The step runs again under its own key.
- **In doubt.** The prior attempt started with no terminal receipt. The step is re-admitted once under `<key>#2`, the replacement key the `spawn_worker` contract names. If `<key>#2` is in doubt too, the flow ends with `GraphResult.stopped.reason` `in-doubt:<node>`.
- **New.** Nothing is journaled for the key, and the step runs.

A key is admitted again only for the same profile and task. A join target's task is `{ from: { nodes }, evidence }`, with the members in declared order and each one's latest result in `evidence`, so the member a replay settles last does not change it. A route spawn's `successorOf` names the node's latest settled worker, a replayed one included, and is not part of that identity.

A replay repeats the order in which the results were first acted on, whatever I/O each one needs and wherever its node stands in the graph. Settlements were acted on one at a time in cursor order (`seq`). A gate decision's row holds its place in `followed`: its number among the run's decisions, and in `after` the worker whose result was routed last before it. The replay follows the decision there, even when the rows of two decisions were written in the other order; an answer the journal does not hold is followed after everything it does. So a condition, a counter and a task's `evidence` read what they read the first time, and each key gets the same task. What one result makes the flow do is chosen at one instant, before any write, so a slow write cannot change it either.

A decision's row is written once the caller's `onCoordinationEvent` returns. While that hook hangs, this decision starts nothing, and neither does a later decision of the same gate or a step that reads it. The rest goes on until the run's deadline, with one exception: a worker's result whose next step reads the decision waits for it, and the results of other workers wait behind that one, because they are routed one at a time. A hook that throws once ends the flow with `GraphResult.stopped.reason` `route-step-failed`, as for any other routed result. A hook that keeps throwing also refuses the record of that ending: the run then fails with the hook's own error and has no `stopped`. In each case the row is missing, and a resume follows the answer recorded in the run directory after everything the journal holds.

A gate decision journaled before the kill is replayed without calling `decideGate`. So is an answer recorded in the run directory (`answerGate`) before or after the kill. A gate that was reached and has neither is asked again under the same visit number, and its default stays due when it first was. A gate still open when its run ends is closed, and resuming that run opens it again.

An answer belongs to the question it was given to. The row into a gate names the visit and the question's digest: the edge and result that led to it, the question, the choices and the evidence. A resume gives a question its old visit number only when the digest is the same. Any other question gets a number that the run never journaled, so visit numbers may skip, and it is asked. A question that a resume does not come back to, because the graph or an input changed, is set aside: its request and answer stay in the run directory with `unusedSince`, the journal and the result ledger get a row with the reason `gate-question-not-reached`, and a later `answerGate` for it returns `accepted: false`.

Do not edit a gate whose answer the run has already followed. The resume asks the person again, and the steps that followed the first answer have run: `hold` then stops a run that has already shipped, and `ship` with another note is refused with `key-conflict`. Changing only the gate's `default` is safe: the question stays the same, and an open one shows the new default, due from when it was first asked.

Limits:
- Replayed traversal rows are journaled again by the resumed process. Gate decision rows are the exception: a replayed decision rides the result ledger only.
- A join target journaled before its task named the members (`{ from: { node, result } }`, Runtime 0.338.0 and earlier) conflicts on resume whenever a different member completes the join; the target is refused `key-conflict`.
- Runtime 17 replayed committed results in graph order and wrote no `followed`. Its journals resume: a decision without it is followed at the gate, as Runtime 17 did, and where Runtime 17 had already resumed a run, the edge rows of that walk give the order. A resume that Runtime 17 ended with `key-conflict` is left out of account, so that run resumes too (a pursuit that settled that way needs `reopen`). Two cases may not: a refused resume that had itself started another step from the wrong evidence before it stopped, and a nested flow (a map item or a `run_graph` subtask) that Runtime 17 had resumed in graph order, because its own tree does not record that order. Such a step is refused `key-conflict`, with a message that says what to do, and nothing runs twice.
- Do not resume a run with Runtime 17 once this version has journaled it. Runtime 17 drops a gate's `note` from the next step's task and ignores `followed`, so a run with a noted answer or a decision beside other results can end `key-conflict`.
- A replayed committed step is never a resume target. A `continuity: 'resume'` edge whose prior node settled in a dead process starts its target fresh.
- A journal written before map spawns were keyed holds unkeyed map rows. They match no key, so a flow resumed from such a journal runs those map items again.

`tests/durability/graph-kill-resume.test.ts` proves this in real OS processes with `tests/helpers/durability/flow-conformance-graph.ts`: entry, a two-item map and its join, a builder–review repair loop, a gate, and a terminal verifier. Each case is SIGKILLed at a mid-step instant or a settle boundary of the reference run, or inside the gate's decision. Then:
- the resumed run wins with the reference output;
- each step settles done once, with builder and review settling twice because of the authored repair;
- the resumed process runs exactly the keyed steps that had no done settlement, each once;
- a map killed between its source's settle and its join re-expands, runs only its unsettled items, and runs its join once;
- `decideGate` is asked again only when its decision was not journaled, and one decision row results.

## Content-addressed derivations

`openDerivationLedger` (`/durable`) computes a derivation once and replays it afterwards, in any run and any process that opens the same store.
The `/derive` entry exports the ledger, both stores and `SqlAdapter` alone and loads nothing beyond Node's own modules, so a host that only derives does not load the agent stack; `verify-package-exports.mjs` holds it to that, and `tests/durability/derive-entry.test.ts` derives from a copy of the built entry with no `node_modules` beside it.
An invalid request, option or object name throws `DerivationValidationError` (`code: 'validation'`, as on agent-eval's `ValidationError`, which it does not extend so that the entry stays free of agent-eval).
A request names its transform (`{ id, codeDigest, kind, model? }`), its inputs (`{ name, digest, role, from? }`, with role `uses`, `excludes` or `observes`) and JSON `params`.
Its key is `contentAddress` over the transform, the inputs sorted by name with their roles, and the params. An input's `from` names the derivation that produced it; it is provenance for lineage, not part of the key.
A new code digest, model or salt is a new key; nothing keyed under the old one changes.
An `observation` names the window it observed in `params.freshness`, so the same window replays and a new one recomputes.

One holder computes a key at a time, as `openSqlRunStore` fences a run:
- A claim inserts a `running` row at fence 1, or takes over a row at `fence + 1`: an `open` row at once, a `running` row only after its holder's heartbeat counter stood still for the lease stored on the row. The observer measures the lease on its own clock; no two clocks are compared.
- The holder heartbeats at a third of the lease. The heartbeat proves the holder's process is alive, not that its transform progresses: a transform that can hang bounds itself with the call's `signal` (such as `AbortSignal.timeout`), which releases the key when it fires. A holder whose process could not heartbeat for a lease sends no further heartbeat, aborts its transform's signal and releases the key by a fenced write, which is refused if a successor took it. A holder that finds its fence taken aborts its transform's signal.
- Every write that changes the row is a compare-and-set on `(key, fence, owner)`. A stale holder's publish, failure and release change nothing.
- Outputs are staged under the holder's fence and are visible only joined to a `done` row of that fence, so a stale holder's output is never read. A transient retry starts with no objects, so only the attempt that returned publishes its objects. A host whose own rows must appear with a derivation tags them with the key and fence and reads them the same way.
- A waiter awaits the store's notification (Postgres `LISTEN`/`NOTIFY` through the host's `listen`) or polls, and `wait: 'yield'` returns a pending handle instead of holding the caller. It waits for its `LISTEN` to be active and arms its wakeup before each read of the key, so a publish that lands during the read wakes it at once. A `NOTIFY` that fails after its write committed only delays waiters to their next poll; the write still reports success.

Failures have three classes. `transient` (anything a transform throws unclassified) retries under the same claim with capped exponential backoff, counts each attempt on the row, and once exhausted releases the key unsticky. `input` (`DerivationFailure('input', errorClass, …)`) marks the key `failed` with its error class, and every later call replays that failure. An invalid result, or an inline result above the limit, is `input` for a `code` transform, which returns the same result for the same key, and `transient` for a `model`, `agent` or `observation` transform, whose next try may return a valid one. `budget-refused` releases the key without computing it. `ledger.reopen(key)` makes a `failed` key claimable again, for a failure whose cause was outside the key; a changed transform takes a new code digest instead.

The inline result is small JSON; bulk bytes go to the ledger's object store (`AgentCandidateOutputArtifactPort`, such as `createPrivateCasArtifactPort`) through `putObject`, and only their digests and references enter the ledger. The port must address objects by content: every object of a key is put under one execution id. `readObject` checks the bytes it reads against the output's digest. The record keeps the served model the transform reports, its cost, attempts, start and finish times and the caller's run reference.

`ledger.lineage` answers both directions: `inputsOf(key)`, `readersOf(digest)`, `outputsOf(key)`, `producersOf(digest)`, and the closures `descendantsOf(digest)` and `ancestorsOf(key)`, each optionally limited to input roles. A closure follows only published outputs. An input edge that names its producer (`from`) is followed only from that producer's outputs, so two chains whose steps return the same small JSON stay apart; an edge that names none is followed from every derivation that published its digest. The first claimant's provenance is the one kept, so a closure follows the chain whose computation ran: when two chains reach one key, the chain that replayed the result does not reach it through that key. Lineage reads only edges whose derivation row exists.

A flow graph leaf node opts in with `derive` (see [stored graphs](stored-graphs.md)); `runGraph` refuses it on a node with coordination tools or execution seats, which runs on the managed driver path, and on the target of a `continuity: 'resume'` edge. Before Scope reads the node's materialization, its spawn claims its key: a published key replays as an executor that dispatches nothing and spends nothing, a claimed key runs the node's executor and publishes a usable settle, and a key another run computes is awaited with the worker slot given back until the outcome is final. Each input edge that carries an upstream node's result names the derivation that produced it in this run. A recovered in-flight execution reattaches without the ledger, and its next run computes the key again.

`tests/durability/derive-ledger.test.ts` runs the store contract against SQLite and, with `DERIVE_POSTGRES_URL`, against Postgres, including six connections creating one table set at once, retries that write objects, closures over content-equal results, a holder that fences itself, and a failed `NOTIFY`. `tests/durability/derive-contention.test.ts` runs two OS processes on one key on both backends: one computes and the other replays; and a holder that stops itself with SIGSTOP past its lease (between statements, so a SQLite holder never stops holding the write lock) is taken over at fence 2, its staged outputs stay invisible, its publish is refused, and it replays its successor's result. `tests/integration/graph-derive.test.ts` runs one stored graph under two run ids on both backends, where the second runs no node, and with one changed entry input, which reruns only that entry and what it reaches; a changed executor or run check reruns a node. The gate starts Postgres in a container (`pgvector/pgvector:pg15`) and sets `DERIVE_POSTGRES_URL`; without it the Postgres cases skip.

## Conformance matrix

| Failure | Proven by | Setting |
|---|---|---|
| Coordinator killed before or after dispatch, mid-turn, before or after commit, before or after an effect | Runtime `tests/durability/sql-run-context.test.ts` and the `runDir` graph kill matrix | Real OS processes; synthetic retained provider |
| Flow graph killed mid-step, at a settle boundary, between a map's source settle and its join, or before or after a gate decision is journaled | Runtime `tests/durability/graph-kill-resume.test.ts`, flow matrix | Real OS processes; inline leaves |
| Flow graph killed after a sibling branch settled beside a gate or a fork, whose result a later step reads as evidence | Runtime `tests/durability/graph-replay-order.test.ts` | Real OS processes; inline leaves |
| Two contenders, a stale owner (SIGSTOP, then SIGCONT), lease expiry and takeover | Runtime fenced SQL suite | Real OS processes, SQLite |
| Two processes deriving one key; a holder paused (SIGSTOP) past its lease, then resumed | Runtime `tests/durability/derive-contention.test.ts` | Real OS processes, SQLite and Postgres |
| A manager turn left pending by a capacity refusal, a lost reply, a crash at any retained boundary, or an execution the provider can no longer resolve | Runtime `tests/durability/retained-owner-pending-invariants.test.ts` (seeded sequences) and `tests/kernel/supervise-retained-owner-pending.test.ts` | Production provider executor, owner journal and driver retry; durable synthetic provider |
| Kill during a session resume | Harness conformance case 8 kills the CLI during a resume turn, and the session continues. In the `host-loss` restore scenario, a coordinator is killed during recovery, before the director's session resumes; the next coordinator resumes that same session. Runtime `tests/durability/session-reattach.test.ts` covers kills mid-session with re-attach | Real Claude Code, Codex, OpenCode and Pi; end to end; synthetic sessions |
| CLI killed mid-tool, then resumed | Harness conformance case 7 | Real CLIs, scripted model |
| Host loss, end to end | Harness conformance `host-loss`, restore scenario | Runtime supervisor, sidecar and Claude Code in Docker; shim control plane |
| Coordinator killed during a workspace restore | `host-loss`, restore scenario: the next coordinator joins the in-flight restore, and each box is restored once | Same |
| Snapshot lag | `host-loss`: the restored workspace lacks the work done after the snapshot, and the keyed effect made then is accepted once | Same |
| Duplicate wake | Platform `workflow-suspensions.test.ts`: of two concurrent deliveries to one wait, exactly one resumes the run. In `host-loss`, the second of two coordinators started together exits | Platform tests; end to end |
| Cancellation during recovery | `host-loss`, cancel scenario: no model call or admission follows the cancel. Platform `workflow-suspensions.test.ts`: a settle after a cancel is refused | End to end; Platform tests |
| Host retirement against a create admission | agent-container `retirement-admission-fence.test.ts` | Real Redis |
| Park, evacuate, retire, resume elsewhere | agent-container `parked-evacuation-resume-elsewhere.test.ts` | Orchestrator unit tests |
| A notify retry after agent work | Platform `workflow-engine.test.ts`: the agent runs once, and every attempt carries one key | Platform tests |
| A notify or Hub write in flight at a crash | Platform `workflow-runner-engine.test.ts`, `workflow-crash-resume-process.test.ts` | Real processes |

Each assertion holds where it is proven:
- original ids, keys, budgets, deadline origins, session ids and environment ids survive;
- no node is dispatched twice;
- a keyed effect is accepted once;
- one result is written.

Limits by capability:
- Prime has no receipt. It opens a new ACP session per process and continues history from its agent directory.
- Pi Durable has no adapter and has not run.
- The end-to-end host loss ran Claude Code only, on an emulated control plane.

## Deletion ledger (2026-10-06)

| Removed | Canonical owner | Consumers before | Replacement | Tests |
|---|---|---|---|---|
| `createSqlRunContext`, the single-writer SQL helper (#1586) | `createFencedSqlRunContext` | none | fenced SQL context | fenced SQL conformance (40 cases) |
| `SqlSpawnJournal`, `SqlResultBlobStore`, `SqlStatements` | `createFencedSqlRunContext` | none | fenced SQL context | fenced SQL conformance; the single-writer matrix is deleted |
| `ConversationJournal`, `FileConversationJournal`, `InMemoryConversationJournal`, `SqlConversationJournal`, `runConversation({ journal })`, `conversation_resumed` | Agent App turn store for chat; `supervise` run context for supervised work | none | none needed | the two conversation conformance matrices are deleted with the surface |
| Run-directory layout constants and helpers from `/durable` (`*_FILE`, `REVIEW_DIR`, `pursuitVersionsLedgerPath`, `settleRecordJson`, `deliverPursuitObserver`, `createFileObserverHooks`, `FORK_PARENT_UNCERTAIN_NODES_KEY`) | `supervisePursuit` | none | the readers that remain public | `tests/integration/supervise-pursuit-*` |
| Worker binding paths and wake defaults from `/kernel` (`CONTINUATIONS_DIR`, `workerInteractiveBinding*`, `workerInteractiveAdmissionFile`, `readWorkerInteractiveAdmissions`, `DEFAULT_WAKE_*`, `composeContinuationNote`) | `supervise` | none | `attachWorker`, `readWorkerInteractiveBinding` | `tests/runtime/worker-interactive-attach.test.ts` |
| Four product copies of the plan follow-up attach (GTM, Tax, Legal, Creative) | Agent App `/chat-routes` | four products | `planFollowUpExecutionId`, `resolvePlanFollowUpRequest`, `streamPlanFollowUpEvents`, `createD1PlanFollowUpGate` | [tests/chat-routes/plan-follow-up.test.ts](https://github.com/tangle-network/agent-app/blob/main/tests/chat-routes/plan-follow-up.test.ts) |
| `runDetachedTurn({ resetBuffer })` and the raw `DELETE FROM turn_events` callbacks | `TurnEventStore.resetEvents` | Relationships, Workcomp | store method | [tests/turn-buffer.test.ts](https://github.com/tangle-network/agent-app/blob/main/tests/turn-buffer.test.ts), [tests/chat-routes/detached-turn.test.ts](https://github.com/tangle-network/agent-app/blob/main/tests/chat-routes/detached-turn.test.ts) |
| Supervise wait-state nodes (#1622): `Scope.wait`, `timerAt`, `pollFor`, `waitUntil`, the probe registry, the journal's `waiting` and `woken` events, and the `waiting` status | Platform workflow suspensions and timers | none outside Runtime | `wait.*` in Platform workflows | Runtime vitest; durability conformance |
| `probeSandboxCapabilities`, `SandboxCapabilities`, `SandboxClient.criuStatus` and the checkpoint-fork lineage path (#1623), and the sandbox CLI's `criuStatus` forward (agent-container#9496) | the box's `branch(count)` | none: the SDK dropped `criuStatus()` in agent-container#5227 | `branch(count)` | Runtime vitest |
| `DelegationTaskQueue`, `FileDelegationStore`, and the tools `delegation_status`, `delegation_history` and `delegate_feedback` (#3314) | `supervise` run directory | one application, which reads the file itself and uses `FileDelegationStore` in a test; one package proof, which calls `delegation_history` | `readRunState` and `runEvidence` in code, the `events_*` tools for an agent | `tests/mcp/bin-events.test.ts` |
| Prime's copy of the ACP session client (agent-container#9491) | `AcpProviderAdapterBase` in `sdk-provider-cli-base` | Prime, ACP | the shared base | provider tests |

Runtime's measured surface went from 2,166 public exports to 2,138: `/durable` from 74 to 62, `/kernel` from 1,059 to 1,048, and the root from 313 to 308. Slices D to I removed 5,157 lines and added 1,595 across #1622, #1623 and agent-container#9491, as GitHub counts them. Line counts for each pull request are recorded on #1585.

## Selecting a model on a retained execution

Read the node's current dispatch with `readActiveRetainedNodeControl({ journal, runId, nodeId })` from `/kernel`. Its `profileRef` identifies the worker's authored profile in the run's blob store. Its seat, root segment and materialization report that node's placement when known. An operator must authorize the requested model for that seat and budget.

Reconnect with `reconnectRetainedRun({ provider, controlRef })`. Inspect the execution with `handle.modelChangeCapability(controlRef)`. An absent observation leaves the boundary unknown. When the service reports `next_model_request`, call `handle.changeModel({ operationId, run: controlRef, modelChange: { model, boundary: 'next_model_request' } })`. Preserve the entire request on retry. The handle and provider both compare the exact invocation. A service receipt acknowledges selection. Native assistant records and provider receipts supply separate evidence of the model used.

The change covers only the execution it names. Workers already running keep their own model until each one is addressed, and a worker started later runs the model its manager gives it. A node between two turns has no dispatch, so the read answers null. Pass `betweenTurns: true` to get its last execution instead, marked `turnEnded`: a manager or worker that waits out a refused upstream can be given another model before it continues.

An accepted `next_model_request` change also holds for the session's later turns. The turn's `execution-result.modelChanges` keeps each change it accepted, in order, with the provider's receipt, and the next `execution-input` seals the last one. Runtime 17.0.3 and earlier did not record a change they had read. If a turn accepted one under such a release and was still running when its Runtime was upgraded, read its next `execution-input` and send the change again when `modelSelection` does not name it. A manager's choice belongs to the manager, not to the environment or session it ran in: the journal carries it into a new environment, a fresh session and the turn after an abandoned one. Another seat or root segment ends it, and a worker continued by its key after its budget stopped it starts from the registered model again.

When a harness reports `next_turn`, submit the same control with an explicit `boundary: 'next_turn'`. This queues a selection on that exact execution. When Runtime independently needs another turn of that same native session, for a manager or for a worker that continues after a refused turn, it seals the accepted request and receipt in `execution-input.modelSelection` and binds the model and immediate predecessor in its normal turn digest. A replay honors the sealed choice. Subsequent turns of the same seat and session carry that choice until a new selection supersedes it. A choice staged for the next turn wins over a change the current turn accepted. A run that finishes immediately retains the queued receipt. No additional turn runs.

A queued receipt between two turns is not yet the next turn's model: read the node's next `execution-input` to confirm it. Runtime reads the choice just before it seals that input. A choice sent in the moment between that read and the dispatch is not carried when none was sealed, so send it again to the new execution. When another choice was already sealed, Sandbox refuses the turn with `EXACT_MODEL_SELECTION_CHANGED`. Before Runtime gives an environment back between two turns, it journals a choice staged in its session as `modelSelection` on an `environment-teardown` record with `destroyed: false`. The choice then survives a delete whose answer is lost and a Runtime that dies before it records the delete. A second try that finds another choice journals that one, and the last one wins. After such a record `betweenTurns` answers null until the next turn starts. If the delete really failed, the manager continues in that environment only when the provider confirms it is running. Otherwise its next turn starts in a new environment from the last checkpoint, without the conversation. A turn dispatched in the old environment after the record ends this rule. Runtime 17.0.3 and earlier do not read the choice in this record, so send it again after a rollback. When a try could not read the session, or finds the environment gone with no choice on record, the `detail` of its `destroyed: true` record says so. A choice staged in an environment that was lost before Runtime read it is lost too, and so is one sent while the delete is under way. So is a change the harness accepted during a turn, when Runtime died before it recorded the change and the environment is gone. Send any of these again.

A chosen model can later be withdrawn or disallowed. Runtime does not fall back to the registered model. When the provider refuses a manager's turn before it dispatches, Runtime replays the same sealed input with the same model. By default, three failures in a row with the same cause and no progress end that manager; a refusal the provider marks as final ends it sooner. If the provider calls the model unavailable, the manager pauses between tries. Only its `driver-attempt` records tell you, so read them when a manager stops after a model change. While that input is sealed, and after a turn that Runtime abandoned, `betweenTurns` answers null too: there is no execution to send another model to.

A provider that could not ask its environment has not answered, so Runtime asks again. An agent with a known choice never continues without it. A manager retries within its driver limits. A worker waits until its deadline, or 24 hours without one unless `capacityRetryWindowMs` sets another window, and then fails. During that wait its lead reads the reason in `WorkerProgress.note`; the journal has only `execution-evidence` of kind `retained-read` with the operation `model-selection`. A lookup alone may not wake a suspended environment, so such a worker can wait that long. When a session nobody is known to have moved cannot be read for three minutes, the agent continues on the model it has, and its journal gets an `execution-evidence` record of kind `model-selection-unread` that names the last execution. A choice staged on that execution was not carried: send it again. A manager that starts a fresh session, or continues after an abandoned turn, looks once. If that look fails it keeps the choice it knows and writes the same record, so the model it runs on can be older than the last one you sent. An older service that never reports a model boundary is not waited for.

Direct owners of a completed retained run may choose the model on an explicit `continueNative` request. Its turn digest includes the model and its boundary proof binds the source. An explicit run segment can change the registered root's placement when the operator authorizes it.
