## 18.0.2

Everything listed under 18.0.1 ships with this version. 18.0.1 itself was never published: its release check found two versions of the CLI Bridge provider in our test installation. Only Runtime's own tests used them.

## 18.0.1

A bill for a whole turn now keeps a dollar limit open. Claude Code and OpenCode report every model call without a price, and the Sandbox then states the turn's real charge on `result` and `done` with `costProvenance: 'billing-receipt'`. Runtime counted that charge, but in two places it still called the cost of the turn unknown, so a team with `maxUsd` could start no further worker:

- A worker on a provider with retained control, when the exact result read at the end repeated the same cost without the mark.
- A worker on a Sandbox client, `sumSandboxUsage`, and a box turn read by `streamObservedAgentTurn`, as soon as one call came without a price.

The marked total now pays for every earlier call of its own turn, and counts once however often it is repeated. A total without a mark, a catalog price, a total that says `costKnown: false`, and a turn that ends without its bill stay unknown. Token counts do not change.

`spawn_worker` and `cancel_worker` now answer only after their effect is on disk. If the Runtime process dies right after the answer, the next one knows the worker it started, and tells a cancelled worker to stop again. Before, such a cancellation could be lost, and the worker ran on and cost money.

An agent whose tool calls Runtime makes itself (`materializeLocalMcp`, `createMcpEnvironment`) no longer loses the end of a long tool result. It sees the start, cut between two paragraphs or lines, with a note on how much is left, and reads on or searches the rest with a new tool, `read_tool_result`. Before, everything after 2,000 characters (1,500 in an environment) was dropped and nothing said so. Such an agent is offered one tool more than before.

The analyst of a failed run now sees the first and the last steps of a long run, and how many are not shown. Before, it saw only the first characters, 1,200 by default, so the end was missing. `observe` now says when it leaves out a part of the output.

A provider's native JSON result may be larger than 1,024 entries in one list or 16,384 characters in one text. Runtime now reads such a result from the receipt's `value_json`. Before, it refused the receipt, and the turn ended without its answer.

Runtime now needs `@tangle-network/agent-interface` 5.10.72 or later.

Emoji stay whole when Runtime shortens a long text, such as a tool result, for a model. A request to the Router or a Bridge replaces half a character with `�`, because strict model APIs refuse a request that holds one.

## 18.0.0

The `profile-authoring` skill asks for an exact output format only where a program reads the result. For a page, a design or prose, the brief names the reader and what they must be able to do with it, hands over one strong example, and leaves the form to the agent.

The receipt of a cancelled manager with a cloud machine of its own said `applied` as soon as the manager had settled, also when the provider had not yet deleted the machine or refused to. It now stays `requested` until the provider confirms that the manager has stopped, and says `machineMayRemain: true` until the machine is released, for example while the provider keeps it under a retention hold. The cancel file in the run directory becomes `cancelled` at the same moment. The end is stored even if nobody reads the receipt again, so a restart no longer turns it into `unknown`.

An agent you move to another model stays on it. A change its harness accepted for its next request was lost when its next turn began, and a worker that continued after a refused turn ignored a model chosen for that turn. Both now carry the choice, a manager also into a new environment or a fresh session, and the run's journal records each accepted change on `execution-result.modelChanges`. `readActiveRetainedNodeControl({ betweenTurns: true })` also returns an agent between two turns, marked `turnEnded`, so you can change its model while it waits for a limit to reset. Without the option it still answers null there. A provider that cannot say which model was chosen is asked again; if it stays silent for three minutes and no choice is known, the journal records `model-selection-unread` and the agent continues on the model it has. A manager's turn on a chosen model that was in flight under 15.0.9 to 17.0.3 is rejoined after the upgrade instead of being refused and run again. A change such a release had already read before the upgrade is not in its records: send it again.

A Codex turn read from a provider's live stream now records its tokens as a whole count. Codex reports use after every model request, and a provider can copy those counts to its events without saying what they cover. Runtime added them up but marked the turn `tokensKnown: false`, also when its final count arrived, and the `usage` of a `prompt()` through `providerAsSandboxClient` was missing. The count is now read with the scope Codex states, and each request has its own receipt. A turn that stops early still keeps what it had used, marked as a floor. Runs read by replay, as every supervised worker on a provider with retained control is, were already counted.

An executor that runs as a Sandbox client (`inlineSandboxClient`) keeps an incomplete token count. Before, a count marked `tokensKnown: false` reached the run as zero tokens.

A long run no longer loses its lead when the lead's saved conversation does not open again. Runtime tries that conversation once more, then starts a new one in the same environment from the last finished turn, as it already does for a conversation that grew too long. Files, workers, seat, budget and deadline stay as they are.

- It applies to every coding agent whose failure carries `session_rehydration_failed`, and to Codex's text `request "thread/resume" timed out` where no code comes with it. The first such failure is always tried once more, also when its producer calls it final.
- `contextTransition.overflow` on the attempt record has a new optional `kind`: `too-long` or `not-reopened`. Records without it are `too-long`.
- A lead that has finished no turn has nothing to continue from, so the run still stops. Its error now says why no new conversation could replace the old one.
- If the new conversation cannot continue either before it finishes a turn, the run stops with `repeated-failure`.
- A restart or a lost connection during the first turn of a new conversation reads that turn back. Before, Runtime looked for it in the old conversation, so the same turn could be paid for twice.

A JSON turn on a provider finds the last object of its final message in one pass, so a long list with one object on each line settles without delay. An object no longer settles as the answer when a list or another object before it was cut off where a value was due, or after nothing but JSON. Quote and inch marks in the prose before it do not change that.

If you run agents through the CLI Bridge adapter: each finished agent keeps its session open, and with it one of the Bridge's places. By default there are 4, or 2 where the Bridge starts agents through systemd. When all are taken, the next agent waits until its deadline. Set `closeNativeSessionsOnDestroy: true` in `createCliBridgeProvider` when no agent continues the work of an earlier one. Leave it off when a graph route has `continuity: 'resume'`, since a closed session starts no turn.

A worker that had finished lost its result when the close of its environment failed, or proved no stop of the agent: a worker whose turn Runtime only streams settled `down`. The same went for a manager with such a worker below it, and a manager on a provider without retained control ran its finished turn again when its own close failed. The result now stands. The settlement carries the reason in `unprovenStop`, which a lead also reads in the `settled` event and in the note it gets while it works; runtime hooks get it in the payload of the settled child; `teardownUnconfirmed` names the environment, and under `environmentPlaces` its place stays taken while Runtime asks again. After a restart the place stays taken when the provider had answered without proof. A worker that crashed still settles `down`. A manager that a resumed run took back and that then finished stayed marked as pending under `retainedAtSettlement: 'keep'`: its environment was not released, a failed close below it was not asked for again, and its key stayed in doubt. It now counts as finished. The teardown answer of a provider environment therefore has `stopUnproven` too, which no longer means that asking again is useless; only `permanent` does. The stop text of a retained execution no longer says that it "was not live" when its environment was not found.

Under `retainedAtSettlement: 'keep'`, a provider could refuse to release the environment of a manager that had finished, or of one of its workers. `teardownUnconfirmed` then listed the worker's environment as kept for a resume, although no resume goes back into a finished manager, and Runtime did not ask again for either. A confirmed stop is remembered, so that the last try, which has no time left to ask for it again, does not keep the machine as evidence. Both are now listed under `environments`, and the end of the run asks again within `teardownConfirmMs`, also when the finished manager worked for one that broke off. The workers of a manager that broke off are still kept for the resume.

A worker that finished while its supervisor was down is no longer lost because a deadline passed before the run resumed. Runtime asks the provider once whether the work ended, then reads the result back and records it, without starting a new turn. The new limit `finished-result-read-seconds` (120 by default) bounds that read, and cancelling the run ends it at once. If the result cannot be read, the settlement says that a finished result may exist. Executors can offer this with the optional `executionEnded` method. It covers workers without Runtime tools of their own; a worker that holds one, such as `submit_result`, and a manager still stop at the deadline as before. So does every worker below a nested manager whose deadline passed while the run was down: only the root's direct workers are asked about then.

A supervisor that takes over a run also stops asking for a computer the platform already refused for good. The refusal is now recorded before the worker's driver ends, so the takeover settles the worker with the same platform failure and creates nothing.

A finished run no longer turns into `no-winner` because its coordination secret could not be deleted at the end. Runtime tries the delete again for at most 5 seconds, then returns the answer and names the secret in the new field `secretsLeft`, with the provider, its name and the reason. The value opens nothing any more.

A manager can give a finished worker its work back. `steer_agent` to a finished worker starts a new worker in the same computer, with its files and its conversation, a new budget and its own result; `spawn_worker` with `continuity: 'resume'` does the same while that computer is kept. The manager gets the result first. The computer then sleeps, where the provider's environment offers `sleep` and `wake`, and gives its environment place to another worker. It is deleted when the manager ends, on `cancel_worker`, after `returned-worker-seconds` (a day), or when the provider does not confirm that it stopped. A computer that comes back with other files gets no turn: it is stopped, kept and named in the reason. When the provider has deleted the computer, the worker ends with that reason. A provider without that pair deletes the computer at the end of the work, as before. A worker that holds Runtime tools, such as one that can start workers, cannot be called back yet; for one on a Bridge the refusal names `continuity: 'resume'`. A worker with a deadline now waits for a place, and for its computer, until that deadline and not for `capacityRetryWindowMs`.

A graph gate is now a durable question that any process can answer. With a `runDir`, Runtime writes the question and its evidence to the run directory; `answerGate` records the answer, `readGateDecisions` and `readRunState().awaitingGates` list what is open, `readRunState().runId` names the run its state describes, and the first answer stands. An answer is followed only by the question it was given to: a resumed run that asks something else under the same gate asks again, and marks the old answer `unusedSince`. An answer that comes after its run ended is refused with `closedAt`. A gate may declare `default: { choice, afterMs }`, which a restart does not extend. An answer may carry a `note`, later nodes may read a gate as `evidence`, and `loopLessons` turns decisions and notes into corpus records the next run reads. Each decision is an `agent.decision` hook event and trace span. An open gate no longer holds up the flow's other branches. `decideGate` still hears of one gate at a time; it now also gets a signal that aborts once its answer is not wanted, and may return undefined to leave the answer to the other channels. `examples/graphs/incident-loop.graph.yaml` is a whole loop in one file. A resumed flow now replays results and gate decisions in the order they were first acted on. Before, a flow whose step listed a sibling branch as `evidence` could be refused its own finished step with `key-conflict` on every resume; journals already stuck that way resume. Do not resume a run with Runtime 17 once this version has journaled it.

A turn no longer waits without end for a tool that hangs while its harness lives on. The new run limit `open-tool-silence-seconds`, 6 hours by default, ends a turn that sends nothing for that long while a command, a file, search or web tool of the harness itself is open. The exact execution is stopped and the turn goes on in the same session, as after `model-silence-seconds`; the error names the tool and the time. Every event starts the clock again, except the pings a Sandbox sends on a timer. `'unlimited'` turns the limit off: set it for a run whose commands may print nothing for longer.

- A turn is never cut while anything else is open: a subagent, a question, a tool of the coordinator or of another MCP server, or a tool Runtime does not know. A question asked while a call is open keeps the limit off until no call is open.
- It also ends a turn that sends nothing while its stream has not shown that it reports a tool call when the call starts, because that silence may be a tool.
- A steerable Sandbox worker counts and shows a tool call whose id an earlier turn already used, as Codex's ids are. It was left out.
- A turn that is read again after a lost connection no longer leaves out a call that repeats one of an earlier turn word for word. After a restart of Runtime, all earlier calls still count.

A manager now hears that a worker waits for its model seat, instead of finding out by asking.
When a worker's seat closes and nothing shows that the worker can go on in this run, its manager gets one `finding` from the analyst `machine` with `state: "waiting-for-seat"`, the `gate`, its `resumeAt` and `willRunInThisRun`. It wakes a manager that had ended its turn. It comes once for each pause, and never for a worker that goes on by itself before the run stops it.
`steer_agent` adds the same fields to its reply for a worker that waits at a gate. Before, it said `delivered: true`, or that the message reaches the worker when it starts, also for a worker that could never read it.
A manager's wake and its re-entry note name the seat and its reopen time, or the budget, where they said "waiting for a slot" for every queued worker.
A note of Runtime about what a worker waits for (`analyst: "machine"`) that the manager has not read no longer makes `submit_result` or `stop` answer `open-work`. The worker itself still counts while it can run.

A lead no longer ends because one new coordination credential was not acknowledged by its box. Runtime offers the new one again, at most a minute apart, and the lead works on with the one it holds for as long as that is valid. This now also holds for a lead whose profile declares `outputFile`, which got a new credential before every turn, and for a run you resume with `coordination.authentication.signingKeys`. When the credential that the box holds after a restart is refused before a new one is installed, that attempt fails, and the next one starts once the box took a new one: no turn runs without its tools. After an explicit `rotateCredential()`, that process accepts no earlier credential. A lead whose very first credential was stored without an answer reaching Runtime starts on its next attempt, with that same credential; before, every later attempt failed with `coordination binding is not ready`. When its box refuses every new credential and the old one has run out, the lead ends at once with `coordination credential ran out and its holder refused a new one:` and the reason, where it went on without its tools before.

When a run directory is locked by a holder in another container or on another host, the refusal now says that this process cannot check it, names that host, and says when to remove the file.

Repairs for leads that run for days. A wait ends at its own time, or when it is cancelled, while a provider still owes an answer to a release. A lead whose environment holds a coordination credential that ran out, or whose signing key or its secret was replaced, no longer works on without its tools: the turn is cancelled, and the next one starts once the environment took a new credential. A credential that was lost in an earlier turn does not stop the next turn at another provider. When a restart releases the machine of a finished worker and can read a transcript that the earlier process could not, the transcript is saved. `secretsLeft` keeps naming a secret until a later end of the same manager deleted it or left it to an environment that uses it; an attempt that failed before it reached the secret no longer clears it.

A transcript or tool trace that cannot be saved no longer ends the run, the worker or the lead it belongs to. Its receipt says `transcript-persistence-failed` or `trace-persistence-failed`, and the finished answer stands. Before, one such failed save stopped the whole run as `durable state unavailable`. A worker's environment is kept until its transcript is saved, which each release tries again. If that fails too, the run's result names the environment as not released. A failed save of the run's own records still stops the run, so that it can be resumed.

A manager whose seats run on two environment providers now goes on at the second one when the first seat reaches its usage limit. Before, the run ended there, because the first provider still held its coordination credential and its name was fixed for the run. The manager starts at the second provider without its files and is told so. Its coordination secret at the first provider is deleted at the move. A checkpoint or environment that stays there is named in the run's `teardownUnconfirmed`, because the second provider cannot delete it. A restarted manager goes on at another provider even while the one that holds its computer grants no seat: that computer stays and is named there too.

A manager that was granted another seat but cannot leave its environment, for example because its provider makes no checkpoints, keeps waiting. Now its run says why and what ends the wait: `gateDetail` beside `resumeAt` in the observer projection and in a lead's view of its workers, and `seatWaits` in the result of a run that ended in such a wait. A manager's coordination secret is now journaled before it is stored, so a run whose process died names it in `secretsLeft` when no later end of that manager deleted it.

A worker that waits for its payer's money gives its environment place to another worker only once the stop of its computer is confirmed, also over a restart of Runtime. Before, a process that died before the stop, or whose stop had failed, left a record that said the computer slept; the resume then started another worker while that computer still ran and cost money. A stop that the provider refuses for money no longer counts as a stop either. The `paused` row now has `keptEnvironment` only with `state: 'stopped'` or `state: 'left'` (the worker ended and left it to the run's owner); after any other row of the wait a resume asks for the stop first. At the end of the day the place is given back in any case, and the reason says if the stop was not confirmed. A model that an operator chose during the wait now also applies when Runtime restarted meanwhile, and a run that stops after the wait, until the next turn's input is written, keeps the worker's environment for its resume.

A resumed run deletes the cloud machine of a worker whose result was saved just before the earlier process died. The worker was settled by that result, and its machine kept running until somebody deleted it. The same holds for a worker that ended over its budget, whose machine the earlier process held for a larger one. A machine that is kept on purpose, with its files or as the only copy of a workspace, stays. One that the provider does not delete is named in `teardownUnconfirmed`. A run that is about to park asks for it once more; if it is still there, the run parks, and the process that wakes the run asks again.

The `spawn_worker` tool now says what `continuity: 'resume'` keeps. A worker on a provider's own computer gets a new computer: its earlier files are gone, and its conversation comes back only if the provider kept it outside the old computer. The tool used to promise that the session continues where the earlier worker stopped. What a resume does has not changed.

A tool call that was running when its worker's process ended is now one call in the run's trace. The process that recovers the turn records only the call's result, so the trace showed two calls: one without an outcome and one without arguments. The one call has its arguments, its result, and the times at which Runtime saw it start and end.

When a provider says that it has no room and then leaves the next creates without an answer, Runtime keeps waiting for room, under the same key and within the same limit. Before, such a silence ended the run early, although its deadline had not come. A create that never heard of a shortage still ends after its usual tries.

More turns end when their model goes silent, and a question to the Router is asked again.
- **Before the first tool call, and on a stream that hides running tools:** such a turn had no limit, because its silence may be a tool. It now gets `open-tool-silence-seconds`, 6 hours by default. This covers a Sandbox worker that has not called a tool yet, and every Bridge route that does not declare `toolCallSpans`. The exact execution is stopped and the turn goes on in the same session. Set the limit to `'unlimited'` if a harness that hides its tools may work longer without an event.
- **Answers that Runtime streams from the Router itself, for a worker or a lead:** the profile setting `model.metadata.stream` turns this on. Comments that only keep the connection open hid a silent model for ever, and a stream that the Router closed as `stream_idle_timeout` failed the worker or the lead at once. Runtime now closes a stream without output after `model-silence-seconds` and sends the request again under a new idempotency key, up to `same-cause-attempts` requests in a row. The last error names the model and how often it was asked. No tool call is repeated, because a tool runs only after a whole answer. An answer that was whole and lacks only its usage is kept.
- **The closed request may be billed, and the new one is billed too.** No receipt says what the closed one cost, so the tokens and dollars of that worker or lead are marked as not fully known. Under a dollar limit Runtime sends no other request after a stream that it closed.
- **Still without an end of their own:** a turn with a subagent, a question or an unknown tool open; a Bridge route that never reports the end of a tool, as Kimi's, once a subagent or an unknown tool was open; a Sandbox stream that never sends a first event; and a provider that cannot stop an exact execution. The run's deadline or a cancel ends those.

A worker that waited for its payer's money now goes on only when its computer has the files it went to sleep with. The `paused` row names them in `files.filesystemId`, also for a resume, and every `wake` compares. When the provider rebuilt the computer from a backup, the next turn begins by telling the worker that files outside its home directory may be missing. When the computer comes back with other files, the worker gets no further turn: its computer is stopped and kept, and the reason says why. A provider of your own that offers `sleep` and `wake` has to return `{ filesystemId }` from `sleep` and `{ files, filesystemId }` from `wake`. `AgentEnvironment` declares both from agent-interface 5.10.68 on.

Without an `analystProfile`, the worker's own profile reviews for `refine` and writes the handoffs of `relay` and the notes of `board`, as documented. Before, a worker profile with tools or `maxTurns` was refused for that one completion, and every such worker has tools. The refusal was swallowed: `refine` and `adaptiveRefine` ended after their first shot, and `relay` and `board` ran without handoffs and notes. `runBenchmark` results from such a setup measured one shot of `refine`; run them again. The worker's tools and turn settings are now left out of that completion, and out of the model check `runBenchmark` and `runStrategyEvolution` make first, which refused these workers too. A profile you name as `analystProfile` or as an author is still used exactly as it is. Every shot, review, handoff or note that fails is now named with its reason in `failedSteps`, in the result of `runAgentic` and in the benchmark cell; `printBenchmarkReport` warns, and a strategy search stores the number in the cell's metrics.

A Bridge run that was cancelled and ended as `unknown` no longer counts as stopped. The Bridge closes a run with that status when it has no proof that the agent stopped, or when it could not store its own record; Runtime read only `terminal: true` and reported the agent as destroyed. The agent is now named in `teardownUnconfirmed` and in the journal with the reason and `stopUnproven`, and a cancel answers `unknown` instead of `cancelled`. Runtime does not ask again, because the Bridge never changes the status of a closed run. A worker or manager whose turn had completed, for example with the message that crossed its dollar limit, keeps its answer. A turn that ends with `[DONE]` and was never cancelled still counts as stopped, because the stream carries no status. A steer that interrupts a turn no longer continues the session after `unknown`: a manager's run then ends with that error, also when the Bridge only failed to store its record, where it used to go on. The agent's own record is still saved. `Executor.teardown` can answer `stopUnproven`: the stop of the agent is without proof. With `permanent` beside it, asking again cannot prove it. Any environment named beside it comes first. A resumed run names such a stop again from its journal, so a fork still needs `acceptUncertain`. A node with several unconfirmed rows is now named once with everything in them. Before, a cloud root whose checkpoint could not be deleted lost its environments from `teardownUnconfirmed`, and `reconcileUnconfirmedTeardowns` could not find them.

An agent's own record is no longer refused unread when its provider cannot say how the run ended. The `harnessTranscript` callback of a provider backend is asked with `ending: 'unknown'`, and its own evidence decides: with `agentStopped: true`, which needs proof that the whole process tree of the run is gone, the record can be complete; without it the record is saved as incomplete and the environment is kept. `agentStopped: false` keeps the environment after every ending. A complete copy that could not be saved is saved again instead of being replaced by a later read. A refused capture says that the ending is unknown. Such an ending still never counts as proof that the agent stopped.

After a restart, an environment that its provider had closed without proof that the agent stopped counted as destroyed, because its lookup found nothing and Runtime had kept the answer in memory only. The journal's `environment-teardown` record now carries `stopUnproven` with the provider's reason, also for an ordinary worker, which had no record of its close. A resumed run reads it before it asks a provider for anything, keeps the environment in `teardownUnconfirmed`, and leaves its place taken under `environmentPlaces`. Only a later close with proof, or a confirmed teardown of the node, ends it. Journals of an older Runtime have no such record and are read as before. Inside one journal tree the order of the records decides, not their clock times. `reconcileUnconfirmedTeardowns` reports an absent environment whose row has `stopUnproven` as unknown instead of confirmed, and one that its delete finds already gone as confirmed instead of deleted.

A run that is resumed after its deadline now reads back every turn that finished while it was down: the root's own, a manager's, a worker's that holds a Runtime tool such as `submit_result`, and those of the workers below a manager. It gets one window of `finished-result-read-seconds` (120 by default) for the whole tree, in which no new turn, worker or environment starts. A run that wins this way names its passed deadline in `resultAfterDeadline`. When a result still cannot be read, or a manager's own time box had passed, the settlement names each agent whose last turn has no recorded result; a run that ended on its deadline says so in `finalCheckError`.

A JSON turn on a provider settles when the text before its answer quotes several brackets together, as in `it starts with "[{"`. Before, the turn failed although the answer was there.

A worker that has execution seats or product tools of its own, and a completion check, now gives up its machine when it settles; since 6.0.0 the machine stayed on until its provider ended it. When such a worker is recovered after a restart, its completion check now decides the result as it does without a restart; since 0.307.0 the recovered worker settled on its harness's own verdict, or on none, and the check never ran.

**This changes what your plan pays for:** when Runtime drives a lead on a subscription, a worker that the lead starts on its own harness, provider and model, through the same provider object and without a `credentialSource` of its own, now runs on that subscription too and counts toward its limits. Before, it read as paid by the Router, as every other worker that names no payer still does.

A worker that `spawn_worker` starts on its lead's own harness, provider and model now also gets the lead's `model.metadata.credentialSource`, listed under `inherited`, when it runs on the same provider object as the lead does then. Before, Runtime copied the other fields without it, and a profile without it reads as `router`. So such workers of a lead on a subscription now run on, and are counted as use of, that subscription, and with shared boxes they get a box of their own. Write `credentialSource: "router"` to have the Router pay. Every other worker that names no payer runs as before, also under a lead on your own `driveHarness`. When `spawn_worker` starts such a worker on a provider backend for a lead on a credential of its own, the reply now says in `payerNote` that the worker's payer reads as `router`. A lead with `seats` that moved to another seat now fills its workers from the seat it runs on, not from its first. A resumed lead whose seat is not selected yet gets `seat-unavailable` for a worker that leaves fields out, and can ask again. A `key` still finds its worker after such a move and after this upgrade, also when the pre-flight refuses the profile as it would be filled now; a failed worker tried again under its key keeps the seat and the payer it was first recorded with. When a graph or `resolveSpawnProfile` replaced the worker's profile, the reply no longer has `inherited`: a graph node names its own payer.

The error for a reproducible Codex run that fails now finds credentials with the key formats from `@tangle-network/agent-eval/redaction`, like the rest of Runtime, instead of a list of its own. Only the credential is cut. The text around it stays, so the error still says what went wrong.

A lead is no longer told that a worker "has shown no activity and may be stuck" while the worker is done and Runtime saves its transcript, checks its work or deletes its environment. Such a worker no longer counts as `stalled` in `observe_agent`, for the wake of a waiting lead, for the stall rule or for the stop after its time box.

Removed `delegate_ui_audit` and the `ui-auditor` profile. To judge a page, use `agent-eval page-judge`.

Gone from `/mcp`: `DelegateUiAuditArgs`, `DelegateUiAuditConfig`, `DelegateUiAuditRoute`, `UiAuditLensFilter`, `UiAuditorDelegate`, `UiAuditorDelegationOutput` and the `createMcpServer` option `uiAuditorDelegate`. Gone from `/profiles`: `UiAuditCapture`, `UiAuditCaptureRequest`, `UiAuditOutput`, `UiAuditTask`, `UiAuditViewport`, `UiFinding`, `UiFindingScreenshot`, `UiFindingSeverity`, `UiLens`, `buildAuditorSystemPrompt`, `parseAuditorEvents`, `LENS_BRIEFS` and `SHARED_AUDITOR_RULES`.

To migrate, delete the `uiAuditorDelegate` option and these imports. The tools that read its saved results are gone too: see the delegation queue entry in this release.

Removed the delegation queue and the three MCP tools that read it: `delegation_status`, `delegation_history` and `delegate_feedback`. Once `delegate_ui_audit` was gone, nothing in this package could put work in the queue, so the tools could only show old records. `delegate` is unchanged: it answers in its own call and never used the queue.

**No deprecation release came first.** 16 of these exports were marked `@stable`, and `docs/STABILITY.md` promises a release with `@deprecated` before a removal. We skipped it because the package itself can no longer fill the queue, and no Tangle repository does. If your own code calls `DelegationTaskQueue.submit`, stay on 17.x until you have moved that work to `supervise`.

**What to change**
- Options of `createMcpServer`: delete `queue`, `feedbackStore` and `traceContext`. The server it returns has no `queue` or `feedbackStore`.
- `AGENT_RUNTIME_DELEGATION_STATE_FILE`: unset it. `agent-runtime-mcp` still starts with it, prints one line that it has no effect, and neither reads nor changes the file. `AGENT_RUNTIME_DELEGATION_STATE_RECOVER` and `AGENT_RUNTIME_DELEGATION_RETAIN_TERMINAL` have no effect either.
- To follow work while it runs, start it with `supervise` and a `runDir`. In code, read it with `readRunState` and `runEvidence` from `/durable`. For an agent, start `agent-runtime-mcp` with `MCP_ENABLE_EVENTS=1` and `AGENT_RUNTIME_EVENTS_ROOT_STREAM` set to that `runDir` as an absolute path, which serves the `events_*` tools. With a relative path the server stops and asks for `AGENT_RUNTIME_EVENTS_JOURNAL`.
- To rate a result, keep the rating in your own store. There is no replacement for `delegate_feedback`.
- Your old records are in the JSON file you named, under `records`. You need no server to read them. A record still marked `pending` or `running` was interrupted: the old server changed it to `failed` at its next start, and now nothing does.

`agent-runtime-mcp` no longer reads `TRACEPARENT`, `TRACE_ID` or `PARENT_SPAN_ID`: it only wrote them on queue records. It also no longer prints that it exports loop topology, which `delegate` never did.

**Gone from `/mcp`**
- Marked `@stable`: `DelegationArgs`, `DelegationPersistenceError`, `DelegationRecord`, `DelegationResumeContext`, `DelegationResumeDriver`, `DelegationResumeTick`, `DelegationRunContext`, `DelegationStore`, `DelegationTaskQueue`, `DelegationTaskQueueOptions`, `FeedbackEvent`, `FeedbackStore`, `FileDelegationStore`, `FileDelegationStoreOptions`, `SubmitInput`, `SubmitOutput`.
- Others: `CoderOutput`, `DelegateCodeArgs`, `DelegateCodeConfig`, `DelegateResearchArgs`, `DelegateResearchConfig`, `DelegationError`, `DelegationFeedbackSnapshot`, `DelegationHistoryArgs`, `DelegationHistoryEntry`, `DelegationProgress`, `DelegationResultPayload`, `DelegationStatus`, `DelegationStatusResult`, `DelegationTraceSpan`, `FeedbackRating`, `FeedbackRefersTo`, `ResearchOutputShape`.

`runTaskQueue` in `/task-queue` is a different thing and stays.

Removed old spellings, and exports that no Tangle repository used. Runs and journals that 17.x stored still load.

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

Removed four more public names. No Tangle repository uses them, and nothing inside this package did either, apart from its own package check.

- `readTraceContextFromEnv`, `createPropagatingTraceEmitter` and `TraceContext` from `/mcp`: the delegation server was their only user. To export the trace of a loop, use `createOtelExporter` and `buildLoopOtelSpans` from the root. To put a supervised run into your own trace, pass `otel: { traceId, parentSpanId }` to `supervise`. These spans no longer carry `tangle.trace.unpropagated`.
- `parseCandidateProfileMaterialization` from `/intelligence`: `verifyCandidateExecutionEvidence` makes the same check on the evidence it reads. `/intelligence` is marked `@stable`, and this name also goes without a deprecation release first.

Runtime also stops writing the old trace pair. A worker's environment gets `TRACEPARENT` without `TRACE_ID` and `PARENT_SPAN_ID`, and a request to CLI Bridge gets `traceparent` without `x-trace-id` and `x-parent-span-id`. Earlier Runtime versions and CLI Bridge have read the standard name first since August. A `cli` worker that gets a new `TRACEPARENT` no longer inherits an older pair from its supervisor's environment. If your worker reads the pair, read `TRACEPARENT`. If you set the pair in the `env` of a `cli` backend to choose the worker's trace, set `TRACEPARENT` there. A `workerTrace` function must now return a `parentSpanId`.

A Worker keeps only the parts of Runtime it imports, so one that runs chat turns through `/durable` no longer starts supervision or agent-eval. Bundlers can now drop unused Runtime modules, and most agent-eval imports name the smallest entry. In Node, `/durable` still loads agent-eval's root; it leaves the rest of agent-eval's campaign code to the first `versions` chain. A process that only runs chat turns loads neither through `/chat-turn`.

A Bridge worker that is stopped before its first reply arrives keeps its native record (`harnessTranscript`). Runtime read the run's digest before it asked the Bridge to cancel, although the answer to that cancel names it, and reported `capture-failed`.

A worker that was to go on in an earlier worker's environment and is cancelled after a restart, before it entered it, leaves that environment to the earlier worker again, with and without `environmentPlaces`. The environment stays when nothing proves that its work was saved. Otherwise it is deleted and the release is recorded under the earlier worker. Since the unreleased change that calls finished workers back, it was deleted without the check and without a record.
A manager whose checkpoints the provider refused at its snapshot limit no longer leaves its environment behind when it ends. The refusal and a lookup that finds no checkpoint prove that none was made.

`environmentPlaces` tells environments of different providers apart when their ids are the same. Before, a run that resumed could count one of them for both and open more than its bound. A worker that waits for the place of a manager whose workers were never taken back is now told why that place is kept.

A JSON turn on a provider now settles an object in a json fence when prose or code in another language follows it, and backticks inside a JSON string no longer close the fence. Another JSON object after that fence is still refused, an empty one (`{}`) and a cut-off one too, and a member of a cut-off list no longer settles as the answer. A graph check's `GRAPH_INPUT` adds `run`: every worker of its graph with the native execution it ran as, read from the journal. `runConversation` retries a participant that answers 408, 429 or 5xx when its call policy allows retries.

A lead that could start no further turn no longer loses what its workers had finished.

- A Codex, Claude Code or other external lead often ends its turn while its workers run. Their results then start its next turn, and that turn's end judged them. When a used up token or dollar limit allowed no such turn, nobody judged them: the run ended `no-winner`, also when a worker had delivered exactly what the run's own check asks for. Runtime now judges them once the last worker has finished, for a lead below the root too.
- Only work that passed its own check counts, and the run's check still decides. A check with `requireSubmission` still accepts only what the lead submitted.

A lead whose turn was sent and broke off still ends as that failure.

Three waits that had no end now have one.
A steer or answer that arrives before a manager's native turn is live is handed to that turn as soon as it takes one, instead of waiting for the next turn. While it waits, its acknowledgement says why the running turn could not take it. A steer the turn refused is offered again under a new id, `<operationId>#2`, and the acknowledgement's `messageId` gives the id that was taken: join the harness's `supervisor_input_observed` events on `messageId`, not on `operationId`. Custom executors opt in with `Executor.steersLive`.
`submit_result` and `stop` no longer call a worker that waits at a gate "still running": they name the gate and when it reopens. A worker whose gate opens only after Runtime stops it for time no longer blocks them. That is the run's deadline, given as `stopAt`: a worker's own time box counts only with `deadlineCheckIn: false`, because a worker that is told at its time box may go on after it.
A turn whose model sends nothing for 30 minutes, with no tool call, subagent or question open, is stopped and goes on in the same session once the provider confirms the stop. If the provider answers that the execution had already ended, its result is read again and settles the turn; its work is not run a second time. A Bridge run follows the same rule: only the status `cancelled` ends it as silent, and a run that had finished is read to its end. If its result cannot be read, a worker stays pending and its key refuses a second start: spawn the work under a new key if it is still needed. A manager is driven again so that its workers go on, which can pay for one manager turn twice. Its tool calls are not replayed: the new turn continues the same session and starts from the coordinator's list of running and settled workers. A Sandbox worker ends after three silent turns in a row (`same-cause-attempts`) without text or a tool call; refusals for capacity do not count. A worker that writes a little in every turn before it goes silent starts that count again each time: only the run's deadline or a cancel ends it, so a run without a deadline has no firm end there. A Bridge worker with no turn left fails with that cause; it never settles as done. The new `model-silence-seconds` run limit sets the time, and `'unlimited'` turns it off. It applies where the stream reports a tool call when the call starts: a retained provider stream that has shown one, or a Bridge route that declares `toolCallSpans`. Any other turn gets the longer `open-tool-silence-seconds`.

A local `pnpm install` turns on this repository's Git hooks, except in CI and on a machine whose global Git settings already name hooks.

`LOCAL_HARNESSES` now holds only the harnesses Runtime can run on this machine: claude-code, codex, opencode, pi, kimi-code, grok, factory-droids and hermes. 16.0.0 also listed openclaw, nanocode and amp, which never ran: the harness registry declares no unattended mode for the first two and no way to choose a model for amp. A profile that selects one of them is now refused with that reason before a worktree is created, and each becomes local once its registry row declares what is missing. A profile whose provider the harness cannot be given is refused at the same point. This applies to grok, factory-droids and hermes, which take a model id and no provider: the id must name the profile's provider, as `grok-4.7` does for `xai`. Until now the provider was dropped without a word.

An agent that Runtime starts on this machine with Codex or Claude gets the tools its profile names. If you start local agents through this library, the apps connected to your own plan, and its plugins and skills, are no longer there unless the profile names them. A Claude profile with hooks still passes one settings file.

Requests to an MCP server over HTTP follow a redirect only on the same origin, or from http to https on the same host and the standard ports, and send the request again unchanged. Any other redirect, a 303 included, is refused with an error that says so. If your server redirects elsewhere, set its address to the final one.

`projectPursuit` now gives one account of a nested lead at any depth, while it runs, after a kill and once settled. `usage` and `cost` hold everything its team used, `ownInference` only the turns it drove itself, and `totals.exclusiveByNode` every node's own share, nested nodes included. A figure that can still grow, or that holds an unmeasured turn, says `tokensKnown: false` or `usdKnown: false`; before, a run with nested leads could report too little and call it known.

A lead that finishes while a worker is still pending now settles with that worker's recorded floor, so the settle record and the parent's budget include it.

An unknown dollar cost under a dollar limit no longer costs a finished worker its result, nor a lead above it, also after a pause or a restart. The cost stays marked unknown and no new reservation is taken from that limit, now including the hires of a lead without a limit of its own; before, the finished work settled `down` as an infrastructure failure. `BudgetPool.reconcile` therefore no longer throws for it: read `usdKnown` and `usdLeft` from `readout()`.

`pursuitRunTotals(pursuit, runId)` gives a run's use over all its attempts, and the live page now shows that instead of the latest attempt alone. A row of `pursuit.runs` covers one attempt.

`readSettleRecord(runDir, { recount: true })` sums the journal again. Use it for records written before 7.0.0, whose `spentTotal` can hold a worker's whole budget in tokens, dollars and iterations as if it were used. When the journal was cut after the run settled, the count says `tokensKnown: false` and `spendGaps` names what is missing.

`turnCount` is no longer zero for a lead, and leaves out attempts refused before dispatch. In history written before this version, a retained lead's turns can count twice.

The viewer no longer shows the bare word "null" under a worker whose recorded result is empty.

A dollar limit (`maxUsd`) now follows one rule: once its dollars are used up or can't be known, nothing below it starts new paid work, and finished work keeps its result.

- A cost counts against every limit above it as soon as it is reported, also while the lead it ran under is still running. Before, a lead without a limit of its own kept hiring past the limit above it, and its workers without a price closed that limit only when the lead settled.
- A manager's running turn ends, but no further turn starts, with or without a `maxUsd` of its own. Running workers finish first; a hire that still waited for a slot is refused, and so are analyst lenses, free ones included.
- A manager whose finished turn has no known cost keeps its answer. Before, the run ended `driver-failed`. A turn that broke off still ends as its failure.
- A subscription model without a catalog price is refused before its first turn under any dollar limit, not only under one of its own. The refusal says which setting asks for the price.
- A subscription turn whose exact price is open, because its cache split, its requests or a part of its count is missing, no longer closes the limit. The limit counts the highest price the reported tokens can have, and the refusal names that part. Reports are unchanged: `usdKnown: false`, and only exact prices as dollars.
- A turn that waits for a machine is not sent when the limit closed during the wait. What a worker used, known or not, counts before the cleanup that frees its machine, also when it was cancelled or its provider reported no use at all, so the hire that waited for that place is refused. A worker that reports an unknown cost while it runs, as an interactive one does, closes the limit at that moment.
- A restart that loses a worker without its own `maxUsd` closes every limit above it for good. Give each worker a `maxUsd`.
- `scope.budget.usdStop`, `DriverAttemptRecord.dollarLimit`, the refusal of a hire (`dollarLimit`) and the manager's error name the limit that closed. A team can pass a limit only by the work that was running when it closed.

A run without a dollar limit is unchanged.

`projectPursuit` now names the run's root in `spendGaps` when its own turns have unmeasured use. `readSettleRecord(runDir, { recount: true })` also notices a cut journal that lost only dollars: it says `usdKnown: false` and leaves the tokens known.

`environmentPlaces` bounds how many worker environments are open at once across a nested team. Omit it and nothing changes. While another worker waits, a manager that waits for its own workers gives its environment back and continues from a checkpoint, so a team of any depth finishes with one. A manager whose environment failed or expired continues in a new one within the same bound: the old one is deleted while the run goes on, and files newer than its last checkpoint are deleted with it. A place is free only once the provider confirms the environment gone, including after a lost create or delete answer and a restart. When every place is held by an environment that cannot be given back, the workers that wait end with an `EnvironmentPlaceError` that names them and says how to free them. While an environment stays only until a checkpoint request counts as never made, they wait, and `waitsFor` of the allocator and `environmentWait`, in `observe_agent` and in a manager's wake, say until when. A create that was cut off and is then refused for room is looked for in the provider's `list` and counts as never made after ten minutes; a provider without `list` leaves a small risk that such a machine runs on. An environment that was closed without proof that its agent stopped keeps its place even when it is deleted, and the error says so: resume with a larger `environmentPlaces`. An agent learns of other runs on the same allocator only how many of their places do not come free.

An operator client can retry a steer or cancel safely. `connectRemoteSupervisorControl(...)` returns `operations`: `apply({ operationId, workerId, ifRevision, kind })` takes effect at most once per id and returns a receipt, `receipt(operationId)` reads it back from any later connection, and `ifRevision` declines the operation when the worker changed, or anyone steered or cancelled it, after `tree()` or `observe()` showed its `revision`. A cancel is `requested` until the worker's stop is confirmed, then `applied`, with `machineMayRemain` while the release of its machine is not confirmed; the cancel files in a run directory now also wait for that confirmation; Runtime repeats a requested cancel after a restart, and a worker recovered by a restart can now be cancelled. A question that was deferred or escalated keeps that decision after a restart: the coordination log and `onCoordinationEvent` get it as a new `question-decision` event with the `questionId`, never as a second `question`. Receipts never contain the instruction. `operations` is absent when the connected Runtime does not support it. A worker that has a seat of its own and a completion check now gives up its cloud machine when it settles; before, that machine kept running after the worker finished.

The profile-authoring skill and `supervisorInstructions` tell an author to put each procedure in `resources.skills`, and name the parts Runtime refuses on a hired agent by default. The description of the be-ambitious skill is quoted, so a program with a strict YAML reader keeps the skill.

Two more ways to spend a strategy budget. `relay` keeps one artifact and gives it to a new worker every leg, with a written handoff instead of the conversation. `board({ members })` runs members on separate artifacts who read each other's notes between rounds, and `board({ notes: false })` is the same team without the notes. In a strategy from `defineStrategy`, steps run at once now return to the calls that asked for them; before, `Promise.all` over `shot()` could give one worker another's result.

**Scores in a comparison can change.** `runBenchmark` and `runStrategyEvolution` now score every strategy on the artifacts it leaves, as `refine` and `sample` always were. Before, `adaptiveRefine`, `sampleThenRefine` and every authored strategy got their best score after any shot, even when a later shot damaged the artifact, so they were favoured over `refine`. The environment's `score` runs once more for each artifact such a strategy opens. A strategy search started before this release starts again as a new search. `runAgentic` on its own keeps the old rule for those strategies unless you pass `scoring: 'final'`. Results name the rule in `scoring`, and `refine`, `relay` and `board` say in `stopped` why they ended, for example because the reviewer of `refine` was satisfied with shots left. `adaptiveRefine` now counts the shot that ended its work in `shots`. See `docs/strategies.md`.

**A module can no longer name its own score.** `loadAuthoredStrategy`, and with it `authorStrategy` and `runStrategyEvolution`, accepts only what `defineStrategy` returned, from a module whose one import is `import { defineStrategy } from '@tangle-network/agent-runtime/kernel'`. A module that imports another name, a type, or re-exports a built-in strategy is refused now. Before, a module could export its own driver, report a score of 1 and be shipped. Strategies are frozen, and a shot on an artifact that is not open returns null.

**Breaking: what a strategy's body gets.** `StrategyCtx` no longer has `scope`, `opts` holds only `workerProfile` and `analystProfile`, and `task.meta` holds only the keys the task lists in the new `shownMeta` (default `visibleChecks` and `entryPoint`). Use `shot`, `critique` and `consult` instead of `scope`, and list a key in `shownMeta` if a worker may know it; `officialChecksFromMeta` with another key needs that too. All of it is frozen, artifacts come without their `ctx`, and the body gets copies of results. Before, a body could replace `scope.next` and score 1 without a check, or read an answer in `task.meta`.

**`budget` is the most shots a `defineStrategy` strategy can start.** It is also the most artifacts a body can open with `surface.open`; one more throws, and the strategy scores zero. Later calls of `shot` return null; before, only the pool of turns stopped it, so short shots gave extra ones. `structuralRollout` with a budget below `k + repairRounds` therefore runs fewer shots than it could. `shots`, `completions` and `progression` in the result are the harness's own counts. An artifact is checked and closed after the shots on it, is checked under `final` only if a shot was started on it, and is closed for a body that left it open.

**A failed check is not a zero.** When the environment's own `open`, `tools`, `score` or `close` throws, `runBenchmark` gives that strategy no cell, names the fault in the row's `faults`, and excludes the task for every strategy; `perStrategy` is empty when no task is left. Before, the strategy scored 0. Throwing from `score` is the one way to say "not scored"; a score with `total: 0` is taken as the same. The SWE-bench environment of agent-bench now throws when its evaluator fails, where it returned a zero with `errored: 1`; a patch that does not apply or makes the tests run past the time limit still scores zero, and new and binary files are part of the graded patch. The benchmark runner no longer trims that patch: `git apply` refuses one without its last line ending. agent-bench now refuses `swebench` 5.x, which cannot grade the dataset it uses; install `swebench==4.1.0`. The report's `faults` counts these per strategy, and the printed report warns when they differ and shows `n` beside `refine − sample`. `createVerifierEnvironment` takes `counts: 'last'`, for comparing strategies on answer tasks; the default still counts the best submission.

Two additions for clients that watch and stop runs from outside.

- `connectRemoteSupervisorControl(...).steer` returns `held: true` when Runtime keeps the message for a worker that has not started. It reaches the worker when it starts, so do not send it again. Runtime always sent this field; the client dropped it.
- `handle.result({ signal, cancelOperationId })` stops waiting when the signal aborts: it cancels the run under that id, waits until the provider confirms that the run ended and rejects with the signal's reason. If that is not confirmed within `native-stop-seconds`, it rejects with an `AggregateError` that holds that reason and why.

A lead that goes on in a new process after its Runtime stopped is now told of every worker that had not finished, by id and label. Before, a worker hired without a `key` was named nowhere in the resume message, so the lead could hire it again and the work was paid for twice. The message says which workers are attached again and will report, which may still run although they could not be attached, and which ended with the old process. A lead that runs in a coding harness is told the same about workers that are not attached. Before, it was told to replace every one of them, also one that might still be running. A lead that runs on Router keeps the workers that may still run beside its task, so it still knows them after its history was shortened.

Use `pnpm capacity:assess` in a source checkout to measure concurrent progress from retained worker observations. The Pier result reader rejects a passed count above its paired total.

Model prices from the Router catalog at fa4d795e8f (committed 2026-12-31): 152 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

A subscription turn that finished without reporting any use now leaves the run's dollars marked as incomplete: `usdKnown: false`, and `usd` beside `tokens` in `spendGaps`. Before, only its tokens were named, while a dollar limit (`maxUsd`) already closed on it. `projectPursuit` now marks the dollars of a subscription turn that failed without reporting its use in the same way, as the run's result already did. What a limit counts is unchanged.

The run viewer says that a worker finished without a result value. Before, it showed a bare `null`.

The run viewer opens a worker whose saved transcript file is gone. Before, that one missing file failed the whole panel, which said it was reconnecting and never recovered. The panel now shows the worker's task and result and says the full recording is unavailable.

Fix the unused type import that stopped Runtime’s provider code from passing TypeScript checks. Worker behavior is unchanged.

A worker's question can no longer lose its answer to another question after a crash. A run with a `runDir` now writes the question to its log before `onCoordinationEvent` sees it, and question ids are random instead of counted. A resumed run calls `onCoordinationEvent` again, with the same event id, for every question its log does not show decided. Treat a repeated event id as the same question, and if you already have an answer, send it again once `onControlReady` was called. The run does not wait for these repeated calls, and one that throws is logged and repeated by the next resume. `answer_question` also accepts the question's text as `question` and refuses the answer when the id names a different question. An answer from a parent manager now carries the id its worker knows.

A worker whose turn is refused because the payer cannot afford it no longer ends at once. It waits for the money, for at most a day from the first refusal, also over a restart of Runtime (`money-wait-seconds`). After three refusals its computer sleeps and gives its place to another worker; it goes on in the same conversation and folder once there is money. It keeps its budget reservation while it sleeps. When the day is over, it ends and its computer is kept asleep with its files. Where the provider cannot let a computer sleep, the worker waits only while another agent of the run is at work, or for three refusals, and for an hour at most, because its computer costs money meanwhile; its computer and its files are then deleted. They are also deleted when its manager ends the run first, unless the run keeps them for a resume. The worker's progress note and its `paused` rows say in one line why it waits. A turn refused before a model ran counts as a cost of zero, so it no longer closes the dollar limit of the run. Any other 402 still ends the worker at once. Do not resume a run with an older Runtime while a worker waits for money or has left its files in a kept environment: the older version deletes that environment.

`runStrategyEvolution` no longer ends the whole search when the error of one proposed strategy is empty, or has a space or an emoji at the point where it is cut to 300 characters. That strategy is refused, and the search goes on.

A finished run through the CLI Bridge is no longer refused because the Bridge and Runtime have different words for the same thinking effort. Runtime still requires that the Bridge took the effort your profile asks for. What the agent received stands in the receipt's `reasoningEffort.applied`, in the Bridge's own words.

## 17.0.3

A turn's price and its token count are now known or unknown separately. A turn whose end carries a complete charge keeps that price when its token count is incomplete, and the count stays a floor with `tokensKnown: false`. A cumulative receipt that disagrees with earlier usage puts in doubt only the part that disagrees, tokens or dollars. An environment transcript whose file listing was cut at 1,000 files no longer reads as a complete native session.

A manager no longer ends between two turns because its next prompt holds half a character, such as an emoji cut in two by a length limit. The half becomes `�`, and the turn runs. Before, the run failed with "candidate document must be finite, acyclic RFC 8785 JSON" and its workers' results stayed unread. Comparing two attempts of which only one names platform attachments also says what changed now instead of failing with that sentence.

A manager or worker now waits for its computer, within its deadline, when Sandbox says that no host is registered yet, that a host agent or the controller is restarting, or that no spare capacity is free. Before, three such answers in a row ended it. A computer already at work still gets three minutes for a restarting host agent. `streamAgentTurn` also accepts a prompt that holds half a character and sends `�` in its place.

A worker whose computer Sandbox refused, with proof that nothing was created, now settles at a known zero cost as `request-rejected`, owned by the platform. Before, any 503 counted as an unknown cost, and in a run with a dollar limit that stopped every later worker. A refusal without the proof still counts as unknown.

A run whose result holds half a character, such as a failure text cut inside an emoji, keeps its `result.json`. The half becomes `�`. Before, the run settled and its record could not be written: "candidate document must be finite, acyclic RFC 8785 JSON".

Runtime now reads what a provider answers when it closes an environment. When the provider says that an agent may still be running, the receipt says `destroyed: false` with that reason and the run ids, and a later release asks again. Once the agent has had 15 seconds to stop, an answer that still proves nothing is the last: the end of the run records the environment as unconfirmed instead of asking for its whole confirm window. A lost connection is no answer, so it is asked again. Before, any close that did not fail counted as destroyed. A provider that answers nothing is read as before.

Runtime remembers such an answer for as long as its process runs: that the environment is no longer found, or answers nothing when it is looked up again, does not turn it into destroyed. Still open: after a restart Runtime does not read the earlier teardown record (`destroyed: false`, with the runs) before it releases, so a missing environment counts as destroyed there.

A transcript read from a retained Sandbox names its native session. When the run has ended and the box's own record names the opencode session, the capture exports that session with its subagents, and `source` carries `nativeSessionId` and `coverageComplete: true` beside the exact node, environment, session and execution Runtime dispatched, so `readVerifiedHarnessTranscript` accepts it. The capture then holds that session's files only. A running session, a missing subagent or a record for another session stays incomplete, as before. Each capture of an opencode Sandbox turn now also exports the agent's own session, about 2 s.

A run whose deadline stops the root in mid-turn no longer loses finished work. It settles `winner` with the result the root's `deliverable` had already accepted, else with a result its workers had finished that passes that check. Before, it settled `no-winner`. A flow graph stopped before its last node still settles `no-winner`. If the check throws or gives no answer, the run settles `no-winner` with reason `deadline`, and `finalCheckError` says why.

Runtime now counts a provider's answer to a close that comes after Runtime stopped waiting for it. When that answer says that an agent may still be running, a later release keeps the environment at `destroyed: false`, also when the provider no longer finds it. Before, the late answer was lost, and the later release could report `destroyed: true`.

A length limit no longer cuts an emoji in two. Error messages, notes to a manager, answer excerpts, test output tails and trace details now end or start at a whole character, so the text an agent reads holds no damaged one.

A manager no longer ends when news of a worker holds half a character, such as an emoji cut in two before Runtime received it. The half becomes `�` and the news arrives. Before, the run failed with "candidate document must be finite, acyclic RFC 8785 JSON" while it recorded the news, and its workers' results stayed unread. News with nothing to replace arrives unchanged, also when it contains itself or is deeply nested.

`firstPlacementWait: 'until-placed'` on a provider backend lets an execution of a run without a deadline wait for its first machine for as long as the provider has no room. It asks again under the same create key with growing pauses until the run is cancelled or the worker withdrawn. Every other wait keeps its bound, and without the setting nothing changes.

A Codex conversation that cannot be reopened in time arrives in two spellings, which now count as one failure. A lead that makes no progress is then tried once more, stops and says why. Before, the two spellings counted as two failures and the tries could go on.

Model prices are read again from the Router catalog of 2026-12-30 (c8dc9fe946). No price changed since the copy in 17.0.2.

A turn that ends before its harness reports a final count no longer reads as measured. Its last running count is kept as a floor with `tokensKnown: false`, on direct Sandbox streams as well as through a provider, and a terminal event that carries no counts does not make a running count final. The running count is never published as a call of its own, so a stream's `llm_call` events still add up to the turn.

A worker whose sandbox is refused because no host has room now says so after one create, with the reason, instead of ending as a timeout after three. Its lead can use agents in its own sandbox. One create may take three minutes, and an unanswered create is asked for once more with the same key, not twice.

A worker on the same-host client (`resolveSandboxClient` with `backend: 'local'`) now counts what the Router billed it, when the Router reports a charge for every turn. Before, its cost always read as unknown, and in a run with a dollar limit the first such worker stopped every later one. When one turn carries no charge, the cost stays unknown, and what the other turns were billed still counts. A worker that can be steered on that client still reports an unknown cost.

A worker's round that fails after its prompt was sent no longer reads as a known $0. What it was billed before the failure counts, and the rest is unknown. A worker that is cancelled in the middle of a prompt still loses the bills it already had, and its cost reads as unknown.

A run with a dollar limit now tells its manager, in the budget argument of `spawn_worker`, that the limit closes for good once a worker finishes whose cost nobody reported. When it has closed that way, the refusal says to run again without `maxUsd`, with `maxIterations` or `deadlineMs`, or with `maxTokens` where the workers report tokens. Before, it asked for a larger limit, which closes the same way.

A run whose dollar limit was closed when it ended now says so in `dollarLimit` on its result, and so in `result.json`: which limit, why, and what to set instead when nobody reported a cost. Before, a lead that got no further turn ended without a word about it, as `budget-exhausted` or as a winner with the work of one worker. The lead of a nested manager reads the same sentence in `subtree.dollarLimit` of that settled worker, whose `done` can stand on a part of the work, and `renderTopFrame` prints it below a durable run.

## 17.0.2

Runtime installs beside `@tangle-network/agent-eval` 4 as well as 2 and 3. Nothing Runtime uses changed in 4.0.0. `@tangle-network/agent-bench` stays on 3, because its stored results were measured there.

`sandboxCheckRunner` runs a candidate through the sandbox's exact launch, so everything the candidate started ends with its check and cannot reach the next candidate's check in the same box. The check program goes in on stdin instead of the command line, and a candidate that outruns `timeoutMs` counts as crashed. A channel with only `exec` works as before. Earlier versions use a plain `exec`: on a sandbox that keeps background programs running after a command, what one candidate leaves there is still running during the next candidate's check. Upgrade if several candidates share one box.

The profile-authoring skill no longer shows a worker that pays from a subscription. Its example runs on `tangle-router`, and the skill says to leave out who pays unless the admitted profile for that seat names it. A lead that copied the old word started workers nobody could pay for.

A run that Sandbox finished, but whose answer was cut off on the way (`ANSWER_INCOMPLETE`), now counts as done. Runtime read it as a failed turn, so a driver, a lead or `runAgentRounds` started the same work a second time, with a second bill and a second push or e-mail. The turn keeps the text that arrived, its events say the end is missing, and the whole answer is in the session's messages.

A lead now hears inside its running turn that a worker finished, failed or may be stuck. It heard at its next wake, after the turn. The note says who, how it ended and which `observe_agent` call reads the result, and workers that end together share one note. It goes to leads whose harness reads a message at its next model call, as `@tangle-network/cli-agent-registry` records it: Claude Code, Codex, OpenCode and Pi with 0.15.600, more with later versions. The provider must offer live steering. Every other lead keeps the wake after its turn. A note is never sent twice when its delivery is unknown; its events then come with the next wake.

`claimsAuthority`, the check `send_mail` runs on a subject and a body, now normalises text before it compares it with the reserved phrases. A message that passes is delivered exactly as it was written.

A call refused because the key's monthly limit is used up (HTTP 402, `monthly_budget_exhausted`) is now treated like every other refusal for money: a lead waits and asks again, or ends as `budget-exhausted`. Before, it counted as an ordinary failure.

Model prices from the Router catalog at e2a674a8ed (committed 2026-12-25): 152 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

Remove an internal depth check nothing called. Router refuses calls nested too deep, as before. No exported name changes.

## 17.0.1

17.0.0 was published without a full production run. 17.0.1 adds the repairs below; it was released after its complete checks and before its first production run.

- A refused connection that a harness only prints, as Claude Code's `API Error: Connection refused … (ECONNREFUSED)`, now counts as an outage and is tried again, up to `same-cause-attempts` (3 unless the run sets it). Before, it counted as failed work, and the second one in a row ended the lead.
- A run whose lead threw while every worker was already down now settles `driver-failed` with the lead's error. Before, it settled `all-children-down` without the error.
- The conformance manifest's cleanup evidence names cases that exist, so `cleanup-settlement` can be proven again. Nothing a consumer imports changes.

It also adds one thing:

- Tool calls and results a subagent makes now carry `childId`, the id of the call that started it, and `childTitle`, its name, on `ExecutorProgressEvent`, `RuntimeStreamEvent` and in `root-stream.jsonl`, when the provider says which subagent made them.

## 17.0.0

`spawn_worker` now asks a manager to give a `goodWhen` command for every worker whose output a program can test. Its description says the command must fail on missing or wrong output and pass on a correct "nothing found" report, and that a criterion alone is recorded as not judged unless the run's `judgeWorker` reads it. No behavior changes.

The private store's local budget now counts an object stored while a full offload pass was running. Before, the pass left it out of `localObjects` and `localBytes` until the next full pass, so a host could keep more than `localBudgetBytes`. No stored bytes were lost.

One failed turn no longer ends a subscription run that has a dollar limit. When a turn fails or is cut off and its harness reports no use, only that turn fails: the agent tries again, or its lead hears why, and the run goes on. Before, the unknown use closed the limit for the whole run.

The turn's use stays unknown and is never counted as zero. Its receipt in `subscriptionTurns` has no `usd` and says `failed: true` (new and optional), and the run's total says `tokensKnown: false` and `usdKnown: false`. A subscription bills nothing for such a turn, and the limit goes on counting every turn that reports its use. The list price of the lost turn is missing from that count, so only a spend whose every receipt has a `usd` shows that a limit was kept. A turn that finishes without reporting its use still closes the limit, and so does an unknown bill.

A run that stops because its records could not be saved now keeps every manager's coordination credential, so a nested manager's kept box can hand in and hire again once the run resumes. Before, only the root's credential survived. A resumed run also stores that credential with the lifetime of its own deadline, or none, instead of the lifetime the first process stored. A spawn whose record cannot be saved no longer raises an unhandled rejection in the supervising process.

A supervisor's memory no longer grows with everything its agents stream. The events and tool calls of a turn go to the run's files as they arrive, and a finished turn is read from its stored result; memory keeps where each item is. Stored results keep their bytes and addresses. `ResultBlobStore` has an optional `openList`, which the file store implements and which returns a `StoredListWriter`: a store without it leaves the turn in memory, as before.

A call the provider refuses because the payer's balance or budget is too low (HTTP 402 with a code such as `balance_below_useful_answer` or `insufficient_balance`) no longer uses up the retries for transient failures. The provider refuses it both when the money is gone and when another call only holds it, so Runtime asks the run which it is:

- While another agent of the run is at work, a refused root or lead waits and asks again: after 2 seconds, doubling to 5 minutes, and at once when that agent ends. Its agents keep working.
- When the refusals repeat and nobody else is at work, the money is gone, and it ends as `budget-exhausted`. A root with `driverRetry.pauseRootStops` pauses instead: 2 seconds at first, doubling to 60 minutes, and a steer ends the pause. A lead below such a root waits with it.
- A refusal read back from an earlier process does not count. A run that is reopened starts a new turn at once.

The same holds for a computer the provider refuses a root or lead for money. The provider's code and figures stay in the attempt's error. A 402 with any other code is handled as before.

The Tangle provider sends a tool's picture in three places (`data`, `normalized` and `providerEvent`). All three name the one stored picture, so neither the turn nor the root stream holds it whole.

`priceTokens` now uses the price in force on the date of the Router catalog it was copied from. Before, a model with a dated price change could be copied at the wrong one: Gemini 4 Argon stayed at the rate that ended on 30 November 2026, half of what the Router charges, and Gemini 3.8 Flash already carried the rate that starts on 1 January 2027. Work whose provider reports no cost is estimated from these prices. Ordinary dollar limits do not count an estimate, but a subscription session's `maxUsd` is checked against them, so there a limit on Argon let through about twice the list price it named.

A worker that can write to its siblings (`peerMail`) keeps its open turn when the run's process is replaced. Its mail address was a random path held only in memory and part of the request a replay must match, so every such replay failed with "retained run intent conflicts with replay material". The address is no longer part of that request, and with `coordination.authentication.signingKeys` it stays the same across processes, so a recovered worker still reads and sends mail.

The machine size a `spawn_worker` call asked for is now journaled and asked for again on recovery, and it applies to workers that lead workers of their own.

A replay that does conflict names the parts of the request that differ, never their values, and counts toward `same-cause-attempts` whatever its siblings are doing, so the worker ends after a few tries and its lead reads why.

A turn that the Router refuses with `provider_disabled`, because every company account for that provider is refused or paused, now pauses like its other provider refusals instead of ending as a failure.

Model prices from the Router catalog at 7aa2349fee (committed 2026-12-24): 152 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

A run's record can now say a worker's output was bad. A manager names what would show the work is good with `goodWhen` on `spawn_worker` (a command, a one-sentence criterion, or both), and the run's `judgeWorker` answers before the worker's environment is released. The worker's `settled` record and its manager then carry `judgement`: `pass`, `fail` or `not-judged`, with the reason and who judged. `valid`, `score`, selection and retries do not change. `steer_agent` takes an optional `expect`, recorded with the instruction, for what the steer should change and by when.

A driver turn that ends with Sandbox's `model_request_flagged` code stops the run instead of retrying, and a turn's `models_called` frame fills `nativeReportedModels`, so a settlement names every model the turn called.

A long lead turn now saves. Runtime wrote a finished turn as one string, and JavaScript refuses a string over about 537 million characters, so a turn that streamed more than about 210 MB failed at its last step with "Invalid string length". `FileResultBlobStore` now writes and reads a result in pieces, the stream file is written in bounded pieces, and a turn's copies share their text, so a 680 MB turn saves within Node's default heap. Records already on disk still open, and a run that failed this way can be resumed. A failure record now also carries the error's stack.

When an operator gives a run more time, its open workers get it too. A resumed worker used to take back the deadline recorded when it started. For a worker without a time box of its own, that was the run's old deadline, so it was stopped as "child deadline exceeded" as soon as the run resumed. It now follows the run's new deadline, or has none when the run has none. A worker whose lead gave it a time box still ends there.

A run without a deadline now goes on reading a turn it cannot reach for up to 24 hours per outage, as a run with a deadline already did until that deadline. Before, one failed read could lose a worker to its manager while the worker was still running. A status read that gets no answer now counts as an outage and no longer abandons the turn. `capacityRetryWindowMs` still sets a shorter wait.

A turn that ends with `TURN_PREEMPTED`, because its computer was moved to another host, now counts as a platform interruption, like `EXECUTION_INTERRUPTED`. A play continues it instead of reading it as failed work.

`release:check` is now four scripts, `release:check:package`, `release:check:latency`, `release:check:suite` and `release:check:queues`, which it runs in order. Each can be gated by itself, so a release is checked on several hosts at once and a failed part is run again alone.

Remove the unused `conformance:capacity` script. Nothing a consumer imports changes.

A picture in a tool result is now stored once. Runtime kept each picture as base64 text in the turn, in `root-stream.jsonl` or the node's stream, and in the finished result. The text now goes to the run's blob store, and the event holds `runtime-blob:sha256:<hex>` in the same field; `FileResultBlobStore.get('sha256:<hex>')` answers the text. This covers base64 of 8,192 characters or more inside a tool call; an agent's own text never changes. When a restarted supervisor is sent a running turn from its start, the stream file no longer takes a second copy of tool calls and results it already holds. Older records are read as before.

An operator can give a run that stopped before it settled more time. `supervisePursuit`'s `reopen` with a `budget` used to need a settled run, and a plain resume refuses any changed limit, so a run whose deadline had passed could only settle. On an unsettled run, `reopen.budget` may now lift or extend the recorded deadline, and nothing else: every other limit must equal the recorded one, earlier spend still counts, and a stop already requested is still applied. The `reopened` journal event has no `prior` for such a run.

`withdrawRunCancel`, exported from `./durable`, takes back a run cancel that no supervisor applied. A cancel request outlives the supervisor it was written for, so the next start of the run applied it and ended a run its operator meant to continue. The withdrawal names an operator and a reason, keeps the request under `cancellations/withdrawn/`, and refuses while a supervisor may hold the run, once any supervisor answered the request, and for a settled run.

A lead can see when a worker has no machine. `observe_agent` says since when the worker waits, how often the provider refused it and when it asks again, and such a worker is never reported as running, steerable or stalled. `steer_agent` and `answer_question` hold a message for a worker that has not started and deliver it when it starts. The lead hears once when a worker is refused a machine and once when that worker starts.

`observe_agent`, the tree and event views and the `spawn_worker` outcome now say why a waiting worker has not started: its admission `gate` (`slot`, `budget` or `seat`) and, for a model seat, the `resumeAt` when that seat reopens, next to the worker's own `deadlineAt`. When the seat reopens after that deadline they add `willRunInThisRun: false` and a `waitNote`, so a manager can cancel the worker or do the work itself instead of steering a worker that cannot act in this run.

`DownMessageDeliveryOutcome`, exported from `./kernel`, gains the member `'not-started'`, which `steer_agent` reports for a live worker whose inbox is not open yet (see the `steer_agent` entry below). It is the `outcome` of a recorded down-message delivery and the key of `downMessageRefusalReasons`, so code that switches exhaustively over it, or keys a `Record` by it, must handle `'not-started'`.

The profile-authoring skill now says that a harness's own tools, subagents included, stay on when a profile leaves them out of `tools`. Switching one off takes `false` and a reason in `metadata.toolsOff`. No runtime behavior changes.

`runToolLoop`, `streamToolLoop` and the manager's brain loop now run on one tool loop. When a provider, or Tangle Router passing on its message, refuses a request as longer than the model's context window, the loop shortens the old middle of the conversation and sends that turn again; the first instruction, the latest user message and the latest tool calls with their results stay word for word. No request is shortened before a refusal. Each shortening is reported: `historyShortened` on the next `event` step of `streamToolLoop` and on the `ToolLoopResult` of `runToolLoop`.

`spawn_worker` now copies the harness, `model.provider`, `model.default` and `model.reasoningEffort` a manager leaves out of a child profile from the manager's own stage, when every one of those the child does name matches it, and lists what it copied as `inherited`. The reply also says whether the new worker can start workers of its own (`canLead`, with a `leadNote` saying why not). A profile field written in the wrong place is refused with where it belongs; a budget refusal states the one amount a new spawn can get, what is free now, apart from what running workers hold; a workspace that cannot be read for now returns `workspace-unavailable` with `retryAfterMs`; and `spawn_worker` no longer offers `resources` where the run admits no machine request, or `budget.maxUsd` where the run has no dollar limit. A coordination tool call that returns a refusal is recorded in `tool-timing` with `ok: false` and its `refused` code. New type exports: `SpawnCeilings`, `TemporaryReadFailure`.

`steer_agent` now answers `delivered: false, outcome: "not-started"` for a live worker whose inbox is not open yet, telling the sender to try again shortly instead of "can never receive"; `runtime-has-no-inbox` and its "can never receive" wording stay for executors that truly have no inbox.

## 16.0.0

`spawn_worker` and `run_graph` read a file inside the manager's workspace however its path is written: absolute, `~/`, relative to the workspace root, or relative to the one top-level folder that holds it. A binary file under `resources.files` arrives as `<path>.b64` with the restore command in the child's instructions. Paths outside the workspace stay refused, and a refusal names every bad file and the call that works. `environmentReader` takes the environment's `exec`; without it only root-relative text paths resolve.

Model prices from the Router catalog at 611fb16211 (committed 2026-12-20): 127 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

Runtime reads harness token usage through `decodeUsage` and `USAGE_ROWS` from `@tangle-network/harness-sessions` (now `^1.0.32`): `decodeHarnessUsage`, `parseCodexUsageRecord`, the opencode `step_finish` projection and the shared-box opencode step receipt all decode with the same rows the Sandbox, cli-bridge and agent-eval use. Codex and Claude reports keep `input` and `output` required; an unreported cache or reasoning counter is now absent instead of a refused receipt, and a Claude `assistant.usage` delta frame that omits an unchanged counter reads as no change. Harness transcript capture takes its roots from each harness's harness-sessions store declaration, so it now covers every harness with a text store (Kimi Code, Factory, Grok, nanocode, Prime, Exo and the XDG and archived Claude and Codex roots) instead of four. Tool-part decoders are keyed by wire shape (opencode part, Anthropic `tool_use`, OpenAI tool call) and each harness names the shapes it emits.

Local harness commands are now built from the `@tangle-network/cli-agent-registry` harness rows (`^0.15.591`) instead of Runtime's own five-row table. `LOCAL_HARNESSES` is every registry row with a plain one-shot exec launch that the profile materializer also lowers: claude-code, codex, opencode, pi, kimi-code, grok, factory-droids, amp, hermes, openclaw and nanocode. So harnesses such as `grok` and `factory-droids` run locally. Model, effort and permission flags come from each row's exec-wire controls through `resolveControls`. A control the local path cannot pass (a hook, an environment variable or a file) is refused at admission. Profile MCP admission reads the materializer's config row (`@tangle-network/agent-profile-materialize` `^1.1.571`). The native sub-agent tool lists and the worker-lineage aliases are read from the rows. The argv for the old five harnesses, including reproducible Codex, is unchanged.

Breaking (`@tangle-network/agent-runtime/mcp`):
- `LocalHarness` widens from the five ids `claude-code | codex | kimi-code | opencode | pi` to every local registry row's id. Code that switches exhaustively on it, or assigns it to a narrower union, no longer compiles. Migrate by matching on the string id with a default branch, or by testing membership with `LOCAL_HARNESSES.includes(id)`.
- `collidesWithHarnessNativeTool` returns `ReadonlyArray<AgentHarnessId>` (the registry's harness ids) instead of `ReadonlyArray<'codex' | 'claude-code' | 'opencode'>`. Treat each entry as a harness id string. Which harnesses publish a sourced list is now each row's `events.subagentTools`.

A pi harness invocation now passes a profile's provider as `--provider <provider> --model <id>` instead of throwing for every provider but anthropic.

Model prices from the Router catalog at 1ba5954219 (committed 2026-12-19): 127 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

## 15.0.18

Reduce connection resets when a coordination client reuses an idle HTTP socket after an event loop stall. The listener allows extra time for queued bytes without retrying a tool call or extending its execution deadline.

Report live, queued and available worker slots on each spawn without rebuilding the full history of the manager's children.

Trace graph checks through success, failure and recovery. Each attempt links to its command receipt, and replaying a receipt adds no extra tool call.

Graph runs now accept the same `onCoordinationEvent` callback as ordinary supervision. Runtime waits for the caller to commit each record before applying the graph's own routing.

When a graph resumes after multiple interruptions, a check with an initially unknown profile now stops if its committed receipt is missing or changed. An intact receipt still replays without running the command again.

Release checks run independent integration tests side by side once the timing and memory checks finish. A failure in any group still stops the release.

When a retained worker times out, keep usage reported during cleanup as a lower bound without accepting the late answer.

Model prices from the Router catalog at 9d2d20c8f4 (committed 2026-12-16): 127 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

Managers drain child results in publication order without rescanning the whole team or attaching another listener to every unfinished worker on every read. Waiting readers can resume after an empty batch, and each result still waits for its journal acknowledgement.

Nested managers watching the same inbox share a timer. Idle managers wake when requests change. Pending cancellation and steering keep their regular checks.

## 15.0.17

Provider executions can carry a per-environment model send budget through creation and replay. Runtime requires proof of the same authorization before dispatching a turn. Supervisory usage limits remain separate. A missing or inconsistent dispatch reply leaves the original environment available for recovery.

When Bridge refuses a retained turn before dispatch, keep its subscription error and sign-in guidance in the graph result and replay.

Runtime now recovers tool actions from both generations of Codex exec recordings. It keeps the actual search query when a start arrives empty and marks declined calls and explicit tool failures in progress events.

A provider manager whose settlement keeps its environment (`retainRestorePoint` for the root, or `retainedAtSettlement: 'keep'`) now keeps its stored coordination secret too, so a reopen in the kept environment renews that secret in place and its harness still reaches its coordinator. Runtime used to delete the secret when the manager's drive ended. Sandbox drops a box's proxy grant whose secret was deleted or created again, so the coordinator refused every call from the reopened box.

Large maps avoid rebuilding the full worker history between settlements. File-backed spawn journals capture a consistent read prefix between local appends and release the write queue before replay.

A retained provider profile with `outputText: true` delivers its final assistant message in `content`. This preserves multiline text, fences and embedded JSON after tool use. Empty answers, incomplete streams and failed native turns remain failures.

Use inline workspace paths in authored `run_graph` node profiles, including nested map items. Runtime pins each path once per call, returns SHA-256 receipts for each mount, and joins retries while reads are in flight.

Large maps and routed flows now look up individual workers directly and skip unused per-item capacity reports. The in-memory spawn journal reads each worker's history without scanning its siblings.

Interactive workers keep separately named steers distinct even when the text matches. Receipts now report terminal acceptance as queued and flag unconfirmed delivery when a prompt conflicts or its outcome is unknown.
Shutdown can settle an in-flight submission even when the provider has not returned its acknowledgement.

Reading a coordination journal now skips rows before the cursor and builds only the requested page. The cursor and count of remaining matches still span restarts.

Supervised drivers now share live usage across nested grants. Measured worker tokens consume their reservation as they arrive and stop active drivers at the team limit. Settlement replaces the in-flight charge. Executors that report only at completion can still exceed their grant before Runtime receives a measurement.

After a restart, managers can continue independent work without first fetching every settled worker’s output. Recovery instructions also distinguish partial files from verified results.

`observe_agent` now skips live event history when a worker read explicitly sets `events: false` without a cursor. The response marks events as omitted and keeps progress, output and settlement evidence. Default and cursor reads are unchanged.

Runtime now reports failed and interrupted OpenCode shell commands even when the tool part finished normally. Streams and traces keep the recorded exit code and output. Older records without an exit keep the tool's reported outcome.

Graph prompt readers and editors can select one inline instruction on a node that keeps the native system prompt. They leave shared YAML and lists of multiple instructions alone.

Nested supervisors share a single pass over an unchanged coordination log. They reopen only their own records in commit order. A changed file is read afresh.

Use `getSqlSnapshotBlobFields` from the kernel to inspect a few fields in a verified SQL snapshot without copying the rest of the result.

SQL replay parses verified chunks directly, avoiding a second full-size allocation for the serialized transcript. Legacy inline records use the same reader.

Retained provider turns now save their tool calls with the attempt's transcript receipt. A coordinator restart or expired workflow can leave a worker without a final result while its recorded calls remain available for inspection.

Release a settled worker through the environment that dispatched it. A later status read can see the same run without owning the native session that occupies its slot.

Retained workers can resume recording progress and usage when the initial event request times out. Runtime reopens the stream for the same execution on providers that advertise replay.

Retained agents now keep the final answer and usage when their recorded result arrives thousands of events ahead of the live reader. Unpositioned and repeating streams still have a bounded drain.

Model prices from the Router catalog at abb46b6ca3 (committed 2026-12-16): 127 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

The local workflow viewer keeps your zoom when you open a file and return to the graph. Long prompts, tool output and saved files fit on narrow screens.

Managers polling the same control inbox in one timer cycle share a file metadata check. Turn boundaries, delivery retries and shutdown still read the current state.

Live assistant output recovers the full text between sampled Sandbox frames and skips repeated snapshots. Repeated incremental words still appear as written.

Reading a large SQL run blob with long unescaped strings takes linear time, and writing one through a synchronous SQL driver yields between chunk inserts.

SQL blob writes capture input at admission and yield before decoding a large copy. The writer packs JSON directly into bounded rows, preserving stored bytes and existing record references.

`createFencedSqlRunContext` stores result blobs over 64 Ki characters out of line in `<prefix>_blobs`, one bounded INSERT per 128 Ki-character chunk, and parses them only when read, in time slices. Loading and replaying a run with large transcripts no longer holds the event loop for hundreds of milliseconds per record. Existing inline blob records still load. A deployment that creates Runtime's tables itself must add `<prefix>_blobs (run_id TEXT, digest TEXT, char_start INTEGER, data TEXT, PRIMARY KEY (run_id, digest, char_start))`.
A Runtime before this release cannot read a run that holds an out-of-line blob record, so roll a deployment back only to a release that has this change.

Workers that deny every tool can finish a single answer without an early deadline reminder queuing another response. The deadline still applies.

Roots with `driverRetry.pauseRootStops` now settle when no reservation refund can restore a positive token or named resource balance. A named resource with unknown usage also ends the wait.

## 15.0.16

A native continuation the provider refused now fails with the provider's answer: the `RETAINED_NATIVE_CONTINUATION_NOT_ADMITTED` error carries the refusal's `acknowledgement` (status such as `boundary_mismatch`, message and actual boundary) and names the status in its message, so a caller can tell a refused operation, which resending only repeats, from a transport failure.

Model prices from the Router catalog at 6c267de267 (committed 2026-12-14): 127 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

A subscription turn on a model the Router catalog does not price now runs when its node has no dollar ceiling (`maxUsd`); its receipt records the tokens with no dollar value. A node with a dollar ceiling still refuses the turn before it takes the seat, because the ceiling counts each turn's catalog value.

## 15.0.15

A paused worker's journal row now carries the deadline its pause moved it to (`paused.deadlineAt`, and `deadlineAt` on the unavailable driver attempt), so a run's records show the worker's clock stopping while its provider is paused.

## 15.0.14

A retained run that the provider replays with a changed event now names the event type and which parts changed (type, data, usage or normalized) in its RETAINED_EVENT_DUPLICATE_CHANGED refusal.

A reopened run whose root won drives its root again. The reopen no longer restores the earlier generation's accepted `submit_result` as the new generation's terminal fact, which ended the reopened root with no turn and the error "resumed scope owner did not re-attest its prior materialization before execution". A submission accepted after the reopen is still restored after a crash.

Model prices from the Router catalog at 41421af2b2 (committed 2026-12-14): 126 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

SQL recording writes serialize large containers in pieces and publish the verified JSON bytes directly. Reads return private copies and share immutable strings. A SQL result blob that contains a view of a SharedArrayBuffer is refused, because its bytes can still change after the write is admitted.

## 15.0.13

Keep reported command exit codes in live progress, saved conversations and traces. Show failed tool calls as failed in manager activity.

The run viewer counts a nested driver’s mirrored receipts once. An older copy in the driver’s journal no longer hides the current attempt or the latest seat.

Idle worker controls check the same durable inboxes without scheduling empty acknowledgement work on every native timer. Pending deliveries, cancellation, input sealing and final passes retain their existing checks.

A recovered manager can add late descendant terminations to a cancellation receipt. Confirmations retain the original runtime abort time so that a prior failure cannot be counted as part of the cancellation.

The local workflow viewer now bundles Sandbox UI 11.0.30, so the CLI serves the same file and transcript controls as the shared viewer.

Pause a worker's clock while its provider is paused: each provider pause moves a nested manager's deadline later by the pause, up to its parent's deadline and its own time box again. A worker that waited out a rate limit is no longer stopped by its deadline for the time it could not work.

Tell a worker to hand in before it stops: near its token grant, and ahead of its time box, including a deadline it shares with its root. A worker cut at its grant or deadline used to end with nothing handed in.

## 15.0.12

Workspace capture and restoration read staged files and signed Git trees in bounded batches, reducing Git process launches on large repositories.

Workspace capture refuses, before persisting any artifact, an archive whose encoded bytes plus decoded entry bytes exceed `maxArchiveBytes` and reports the required byte limit, so a reference can no longer be published that its own restore rejects. Restoring a staged index reuses blobs the bundled Git objects already provide and writes only staged bytes Git does not know, so a clean workspace restores without one Git process per file.

Journal adapters can use an optional `{ forNode }` read hint. The file and memory classes keep their one-argument `loadTree(root)` API, including when used as callbacks.

A new execution binding for a previously settled worker clears the prior attempt’s completion time, result and transcript from the live inspector. The node keeps its original grant, materialization and spend.

Keep every model reported by the provider in the run journal when it disagrees with the requested model. The conflict still prevents confirming the model.

Give other requests and lease renewals time to run while saving and reopening large execution recordings. SQL now detaches each submitted blob once and still checks its address before and after serialization.

Count a repeated empty cumulative subscription tail once when a provider reports incomplete usage on both its result or error and its final event. The token floor and unknown status are preserved.

Managers count live workers from one tree snapshot per wake. Seat recovery and worker cancellation also reuse the same snapshot within each lookup.

Idle worker controls check their request inboxes without replaying the spawn journal. Cancellation tracking still reads the full committed history on first use and follows late descendant settlements.

Starting and settling many workers reads only their own records from an indexed file journal. SQL and in-memory runs can also avoid copying unrelated workers' events. Existing journal implementations need no change. Journals refuse a second spawn for the same node in one tree so replay cannot overwrite its grant.

## 15.0.11

Teach profile-authoring and the default delegation supervisor to generate ambitious task-specific researchers and teams on demand, retain the original acceptance, and adapt from real failures rather than prescribing a fixed roster.

Graph nodes that use coordination tools or execution seats keep their JSON results when the host also supplies a custom leaf executor. Downstream checks receive the graph value instead of the chat transcript.

Runtime uses the installed Sandbox SDK’s backend registry when creating workers and planners. Profiles can select Grok, Cursor, Nanocode and Exo when the SDK supports them. A conflicting backend override still fails before creation.

## 15.0.10

Local workflow inspection follows recorded step handoffs. Select a step to inspect its result, review a patch or download the retained files for that exact attempt. If a worker finishes while you are watching, its recorded result arrives in the same conversation. For OpenCode calls, the live stream now waits for the command when the first update only reserves the call ID.

Import `TopRunOptions` and `TopWorkspace` from `@tangle-network/agent-runtime/tui` when implementing a workflow viewer.

Opening a completed worker with a partial conversation shows the result after its messages and tool calls, in the same order as watching it finish live.

Pass an optional `graphs` map to `loadTopSnapshot` to inspect recorded routes using their original graph definitions.

SQL run inspection and recovery now yield between batches and verify stored results without cloning and serializing every blob again.

Read a worker’s result summary and open or copy the full JSON without scrolling through duplicate output. On phones, return to the file list from a preview, even after a read fails. Compare and download files without losing sight of their names.

## 15.0.9

Cancelling a manager now waits for descendant teardown and usage accounting within the existing cleanup deadline. Concurrent cancellations no longer lose late journal entries to another acknowledgement.

Supervisor child grants now exclude tokens already measured in the parent's current turn. The parent spends its reserved share first and the journal charges that work once at settlement.

Settle a retained result promptly when its replay repeats an already charged frame and stalls. New usage still extends recovery, and incomplete streams retain their measured lower bounds.

Inspect and select a model on an exact retained execution. The supervisor applies a staged selection on its next ordinary turn in the same native session and preserves that choice across retries. Accounting distinguishes accepted controls from observed model usage.

Recover the remaining frames after a retained result when the provider offers replay by stable event ID. This preserves terminal usage on transports that omit a separate cursor.

Model prices from the Router catalog at 0b459b2821 (committed 2026-12-12): 126 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

## 15.0.8

A graph can turn on extra profile fields with a declared boolean parameter. Use `profileWhen` on agent nodes to request native output schemas on supported seats while preserving the original profile when disabled.

A graph manager can submit a map of named node outputs through a harness that encodes the result as a JSON string. Runtime checks and retains the same decoded object. Text results and caller-supplied checks keep their original inputs.

External workers can return their native result when using product tools such as Knowledge search. They keep the same assignment checks as other leaves. Managers still submit results through coordination.

## 15.0.7

Count native model requests once when a provider attaches a cumulative usage snapshot to the same frame. Preserve measured cache reads while enforcing live token limits.

Recover stopped runs whose terminal subscription receipt refined reasoning across earlier requests. Preserve the recorded output, catalog value and spend-completeness markers.

Model prices from the Router catalog at 627da5338a (committed 2026-12-11): 126 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

## 15.0.6

Solo search runs a spawn-capable profile at depth zero. Its root keeps its authored tools and Runtime refuses managed child admission before allocating a worker.

Supervisors can require an exact pending cancellation operation when recovering a stopped run. A stale recovery request refuses execution before admission.

## 15.0.5

Resume and settle a run whose provider reported earlier reasoning tokens with an unpriced terminal usage remainder. Preserve the measured token floor and unknown price across replay, including multi-request turns with known token totals and incomplete cache attribution.

Graph workers that end with malformed JSON can restate their result once in the original provider session when it supports a tool-free turn. Both invocations retain their evidence and share the original budget.

## 15.0.4

The bundled run viewer shows readable tool activity in the worker list and opens a resizable conversation inspector with a full-screen sheet on phones.

Honor structured provider reset times from Bridge so a graph can stop when its deadline arrives before the next eligible turn.

The existing FileCoordinationLog shares a durable append across concurrent events in a file-backed run. Each caller receives its acknowledgment after its ordered record has been synced under the run generation that accepted it.

Treat any harness signal death (`killed by SIG…` / `terminated by SIG…`) like SIGKILL: infra, release the dead execution, and replace once in the same session (#2778).

Open native transcripts for nested scope owners using their journaled parent and recover older self-parent receipts when the journal establishes the same scope and execution attempt. Cold recovery verifies stored workspace captures against the node coordinates recorded by the original writer.

Read nested tree ownership from the original spawn record while preserving the public journal event type.

A rate limit during the first retained dispatch leaves the original attempt pending. Observation of an already dispatched execution can still wait and retry its reads.

Pause retained observation on provider rate limits (HTTP 429 / rate-limit codes) inside the capacity window, then re-read the same execution instead of settling RETAINED_RESULT_READ_FAILED (#2787).

An admitted turn whose provider confirms that the subscription quota is exhausted settles with its original failure and reset time, allowing the supervisor to try its next seat. A credential refusal that leaves the result unknown returns to the existing reconciliation policy. Transient rate limits still retry the same result read.

Model prices from the Router catalog at 067aa46538 (committed 2026-12-09): 126 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

A product tool resolver can bind an informational advisory to its granted node. Runtime appends it to a successful MCP response or includes it at a local model-turn boundary. Structured tool results retain their original shape.

## 15.0.3

Local harness runs, Codex execution evidence, worktree commands and command profile trainers now wait up to 10 s, not 1 s, for a SIGKILLed process group to disappear before they fail with `process group … survived SIGKILL`. A killed member stays visible until its reaper collects it, and on a loaded host those runs failed although every process was already dead. On Linux that error now lists each remaining member's pid, state and parent.

Retained observation now holds a `done` that sandbox 1.0.855 and later build from session status (`endedWithoutTerminalEvent`) when an exact event stream drops or its replay is refused. It starts the exact-result read and takes that `done` as the end only once the read confirms it. Until then it reads the stream again, with backoff, within the capacity window, or until the run deadline when that comes first, so a capacity outage on observation no longer skips the run's frames. When the exact read fails, the observation reports `retained provider exact-result read failed` as its failure. A `done` the SDK marks `replayUnavailable`, after a 404 inside its rejoin, still ends the stream at once.

Expose evaluator-side Git patch capture for protected candidate executors. Pier uses the same detached tree reconstruction as Runtime finalization.

End retained-owner checkpoint cleanup on the first typed Sandbox retention hold (`resume_generation_unconfirmed` or `snapshot_delete_in_flight`), keep the checkpoint owed, and never report the delete as done. Depends on published `@tangle-network/sandbox` (>=1.0.851) and `@tangle-network/agent-provider-tangle` (>=5.0.28); temporary pnpm patches were removed once those versions shipped.

Derivation ledger fixes: a waiter arms its wakeup and waits for its `LISTEN` before reading a key, so a publish that lands during the read wakes it at once instead of after a poll; a holder whose publish is refused stops its heartbeat; a holder that outlived its lease sends no further heartbeat and releases the key; a failed `NOTIFY` after a committed write no longer fails the call; several processes can open one Postgres table set at the same time; lineage reads only edges whose derivation row exists; and `readObject` checks the bytes it reads. An input may name the derivation that produced it (`from`), which lineage closures follow, so chains whose steps return the same small JSON stay apart; opening a store adds the `producer` column to an input table created without it. A malformed or oversized result is sticky only for a `code` transform; for a model, agent or observation it retries. `ledger.reopen(key)` makes a failed key claimable again. Graph derive nodes key on the executor that runs them and the run's check (a stored graph's check by its data, not by the text of the function Runtime builds from it), and `runGraph` refuses `derive` on a node with coordination tools or execution seats, on the target of a `continuity: 'resume'` edge, and in a graph with a command deliverable, whose command a hit would never run. A waiting derive node takes its worker slot back once, when the outcome is final. The derive proofs now run on Postgres as well as SQLite. New `/derive` entry: the ledger, both stores and the `SqlAdapter` type alone, loading only Node's own modules, for a host that only derives. Invalid ledger input throws `DerivationValidationError` (`code: 'validation'`) instead of agent-eval's `ValidationError`, so the entry loads no agent-eval code.

A derivation retried after a transient failure publishes only its successful attempt's objects, and may write the same object names again. A run placed on its profile's inferred primary seat that materialized a turn, parked on a usage limit and resumed in a replacement environment commits the new seat segment's materialization instead of refusing it as changed across resume.

A graph derive node's inline-or-object result is typed as `DerivationJson`, so the package typechecks again, and the derive ledger files from the derivation ledger change pass `biome check`.

Add `openDerivationLedger` to `/durable`: content-addressed derivations computed once across runs and processes under a fenced claim (heartbeat, takeover after lease, compare-and-set publish), with transient, sticky input and budget-refused failures, outputs visible only at publish, bulk bytes in an object store, and lineage queries. Stores: `createSqliteDerivationStore` and `createPostgresDerivationStore` over the host's `SqlAdapter`. A flow graph node declares `derive` and memoizes through `RunGraphOptions.derivations`: a published key replays at zero spend. The agent-graphs authoring reference now states that a flow graph re-expands a map after a restart.

Isolated checks inherit the box image PATH and declared ENV instead of forcing `/usr/bin:/bin`.

Let hosts select and journal a profile's exact primary seat without adding a fallback policy to the profile.

Carry pending supervisor messages into a retained manager's next fresh execution input after a seat wait, including when the coordinator restarts during placement.

Retained tool spans identify the worker and profile that made each call when the run recorded them.

The Router price copy (`src/pricing/router-prices.generated.ts`) is now committed exactly as `scripts/sync-router-prices.mjs` renders it, with Biome leaving it unformatted, so refreshing it needs only node and git; its prices and the Router commit it names are unchanged.

Model prices from the Router catalog at 488de9a4a6 (committed 2026-12-06): 126 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

Export the primary seat policy from `/durable` and the graph derivation worker contract from `/kernel` so callers can type both supervisor options.

## 15.0.2

Checkpoint cleanup records a provider's request-bound refusal and keeps the source when its resume generation remains unconfirmed. Other checkpoints on that source stay pending for a later cleanup after recovery.

A retained leaf whose seat refuses for its usage limit with no typed reset (Codex's words included) ends on that refused turn instead of continuing blind; a typed reset is still waited out, and other capacity refusals still pause and continue.

A provider's absolute quota reset reaches the capacity wait: a failure frame's top-level `resetAt` is kept on the projected failure, and a typed failure that names no reset or retry time falls through to the reset beside it, so a driver or retained leaf waits for it instead of stopping. A kept reset is normalized to ISO 8601, so a zoned value written with a space passes the outcome schema; a reset without a zone is never a deadline.

Verify that the Tangle provider returns the first protected-checkpoint refusal to Runtime settlement and preserves the checkpoint and source.

Model prices from the Router catalog at c398d0fa43 (committed 2026-12-03): 125 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

An authored subscription seat that reports quota exhaustion waits for its declared reset or fresh account admission. When the account service confirms exhaustion without a reset time, Runtime journals an admission recheck. A failed selection can retry the account service without starting another model turn on the exhausted seat.

A subscription usage limit is never a driver failure: Codex's "You’ve hit your usage limit" (typographic apostrophe) is recognized, a usage limit counts toward no same-cause stop, and the model is never redriven blind: a typed reset is waited out, a seat chain asks its seat service, and with neither the node stops after the one refused turn. The unchanged-cause stops are named limits: `same-cause-attempts` (3), `same-deterministic-attempts` (2) and `same-pending-attempts` (2), each settable or `'unlimited'` through `runtimeLimits`.

## 15.0.1

Needed by: tangle-network/disco

Isolated checks batch small input files and stream large files through Sandbox upload sessions before verifying their captured digests in the check box.

## 15.0.0

Retain the provider tool trace when a supervised driver finishes so hosted graph inspection can reopen it.

Runtime can hold a sandbox acquisition through a payer-debt retry window. The public `RuntimeLimitSpec.default` now accepts `'unlimited'`. Check for that value before using the default in numeric arithmetic or arming a timer.

Run authored map item flows inside a protected graph without granting delegation to candidate agents.

Allow stock Pier to run one signed native profile leaf under the candidate trial's existing zero-cost model grant and retain the leaf's execution evidence with the graph.

Subscription executions retain native request counts and their Router list prices separately from billed dollars. Dollar-capped supervisors account for this work and interrupt at a reported request boundary. Admission names unpriced subscription models. Search ledgers retain the price basis and pause a subscription lane on a dated capacity refusal.

Handle the new `subscription-turn` case in exhaustive `UsageEvent` consumers. Its receipt identifies the pricing basis for a subscription request.

## 14.0.0

Retain declared files from protected Pier graph checks through the existing Runtime artifact store so verification evidence can be read after the task container stops.

The public `AgentCandidateOutputPurpose` union in `@tangle-network/agent-runtime/candidate-execution` adds `graph-invocation`. Update exhaustive matches and artifact writers to handle this purpose when storing sealed graph invocations.

Seal a graph invocation from verified candidate inputs and require matching graph and task evidence before independent grading. Stock Pier can opt into protected graph execution for zero-model tasks. When a graph stops without delivering, its run record remains available in the failure evidence.

## 13.0.2

Whole-candidate search accepts the installed Eval release's existing recorder options, including the shared final evidence policy on releases that support it.

Bind sealed profile, strategy and whole-candidate searches to the caller's shared final-evidence ledger, including interrupted searches created with callback-era Eval.

Runtime and Agent Bench support Agent Eval 3 alongside the existing Eval 2 line. The release checks use a shared Eval and Knowledge installation and qualify both Eval floors.

A parked coordinator reports `deadline` when its pause ends exactly at the run deadline, including when the caller already shortened the pause to that instant.

## 13.0.1

Reconstruct a direct maps item's exact executed profile from its retained traversal through `graphFlowSpawnProfile`. The reader uses the same profile and directive transform as live execution.

A driver turn the model provider refuses as longer than the model accepts (`upstream code 1261` with HTTP 400, or a `context_length_exceeded` code) no longer sends the same conversation again until `repeated-failure`; on Discovery run elliptic-grh-open-20261126a the root's one native session was refused twice and the run ended. When the provider still holds the node's retained environment and its last committed turn reads back under its content address, the next drive starts a new conversation in that environment, on the same seat, budget and deadline, given the original task, the coordinator's run state and the end of the last committed answer. That attempt records `contextTransition` (`outcome: 'started'`, the overflow and the verified handoff), charges no failure retry, and the next drive re-enters as `driver-failure` with `contextTransition`. A handoff that cannot be verified (no committed turn, a result that fails its address, an environment the provider no longer holds) stops `terminal-error` with `outcome: 'refused'` and the reason, without creating another environment; a new conversation refused the same way before it serves a turn stops `repeated-failure` with `outcome: 'repeated'`. Neither stop pauses a root under `pauseRootStops`. Under an authored `driverRetry.maxCauseFailures` each overflow counts under its cause, transitions and earlier processes' attempts included, and the overflow that reaches the bound stops `repeated-failure` with `causeFailures` instead of starting another conversation. `DriverContinuationRecord.contextTransitions` counts the transitions. New type exports: `ContextHandoff`, `ContextOverflow`, `ContextTransition`, `ContextTransitionRecord`.

A supervised worker can retry a partial profile mount under a fresh invocation when the Sandbox identifies the worker's create key and confirms its allocation is gone. The retry keeps the worker's attempt and failure allowances.

A read of an admitted retained execution that loses its transport no longer fails the driver attempt while the run's declared deadline allows a wait. On Discovery run real-work-benchmark-20261201a the root's execution was dispatched once, and then 16 driver attempts each reattached it and failed on one read: its exact result timed out twice, its environment read timed out with HTTP 504, or the Sandbox API could not be reached (HTTP 503), before attempt 82 read its typed `provider_quota_exhausted` result. Inside the deadline, a 5xx, a refused connection or a timed-out request to an admitted execution's environment or exact result now waits (Retry-After at least, then doubling to 30 s per wait) and reads the same execution again within the same attempt: no new dispatch, environment, seat or grant. The deadline and a cancel end the wait as before. A dispatch the provider never admitted, an answer naming another environment or session, and a terminal refusal of the result fail the read. Without a run deadline, a transport loss keeps its existing disposition. An explicit placement refusal on an admitted execution uses the capacity retry window independently for the event stream and exact result. The execution journal retains a bounded summary of each recovered read. Provider advice survives the local polling interval, and a nested manager observes its own deadline.

Export the authored graph topology projection so candidate checks can follow named graph references and calls before binding task inputs.

Runtime qualifies against Interface 5.10.40 and Sandbox 1.0.813. 13.0.0 was tagged but never reached npm: between its gate and Publish, cli-agent-registry 0.15.349 published with Interface ^5.10.40, and Publish refused the second Interface copy. Release verifiers now resolve npm as of the cohort's registry cutoff, so Publish installs what the gate installed.

Load a graph from prepared candidate bytes with the exact sealed profile for its admitted node and an evaluator-owned binding for its verified Knowledge snapshot.

Supervisors can steer a retained provider execution by operation ID. Managers can also receive pending instructions with an authorized coordination tool response, including when the tool reports an error.

Native seat selection journals the Sandbox capability refusal and its recovery action. A missing or ended retained environment and an unsupported native grant stop that selection. A provisioning environment can be checked again. When a seat switch fails after quota exhaustion, the original seat still waits for its declared reset.

OpenCode asks the account owner for ordinary seat admission with the exhausted seats excluded. When the owner reports a reset, the node parks. An independently admitted seat starts in a fresh environment.

Reconcile an exact native cancellation after a provider restart. Runtime checks the original execution before replaying its cancellation and preserves its source when cleanup cannot confirm the process has ended.

Model prices from the Router catalog at c05733b91a (committed 2026-12-02): 125 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

Document the authored graph topology projection with its public structural input and output types.

Retained JSON turns carry distinct failure attribution for incomplete event streams and malformed assistant output. Evaluation consumers can keep missing observations unmeasured while scoring completed turns.

## 13.0.0

Runtime now builds and tests against `@tangle-network/agent-interface` 5.10.39 and `@tangle-network/sandbox` 1.0.810, the newest versions its peer ranges admit. A packed consumer previously loaded two Interface copies (5.10.37 from Runtime and 5.10.39 through `@tangle-network/cli-agent-registry`); it now loads one. Peer ranges are unchanged.

Retain CLI Bridge's provider-reported model names separately from setup metadata, even when no immutable revision was reported. Snapshot qualification still requires a pinned model revision.

Export the Runtime token-usage converter used by Eval dispatch. Graph campaign hosts can record fresh input, cache reads, cache writes and output in Eval without pricing cached prompt tokens twice.

Late cancellation during a deliverable check or result mapping retains the completed worker’s usage and reservation accounting.

Interrupted router-tools workers preserve unknown usage for capped resources when the provider has supplied no receipt.

Runtime limits on calls that report progress now bound silence, not total time: `accepted-result-silence-seconds`, `retained-tail-replay-silence-seconds`, `release-checkpoint-cleanup-silence-seconds` and `sandbox-ready-silence-seconds` (renamed from their `-seconds`/`-grace-seconds` forms, same defaults). A silent bridge route probe on a driver turn is asked again instead of refusing the turn, and an awaited durable write records an `AGENT_RUNTIME_DURABLE_WRITER_STALL` warning and keeps waiting instead of failing.

The new optional `driverRetry.maxCauseFailures` (off by default) bounds each cause across a node's whole run, counting the attempts earlier processes journaled: failures of other causes between them, progress, completions, capacity waits and seat-switch holds erase none of the count, every rate limit is one cause, and every attempt keeps its record, with the `cause` it counted under (`DriverAttemptRecord.cause`); the attempt that reaches the bound stops `repeated-failure` with the count as `DriverAttemptRecord.causeFailures`. When set, it replaces the default stop on a third unchanged failure in a row, and re-reading a live root execution within a deadline stays outside it; when omitted, the default stop is unchanged. When a usage limit rotates a seat chain and the chain refuses the switch, the node keeps its seat and waits for the limit's declared reset, never past the run's deadline, instead of driving the exhausted seat again; that attempt's record carries `seatSwitch: 'refused'` and `resumeAt`. A reconnect to admitted work that the Sandbox answers 503 `SIDECAR_BUSY` now waits under its Retry-After and reattaches the same execution, within the window a placement refusal waits (the run's deadline, when there is one), instead of failing the driver attempt.

Coordination tools return a Sandbox refusal’s error code, HTTP status, retryability and advised delay to MCP clients, including when the result arrives later on the original receipt.

Stored graph files express organizations with no TypeScript: node budgets, replicas bound from parameters, named graphs used by reference (a maps edge's `graph: { ref }` and `call` vertices), check nodes inside a maps item graph, numeric (`gt`, `gte`, `lt`, `lte`) and `settles` counter conditions on routes, and a seeded, journaled `draw` among a settled list. Exhaustive `RouteMatch` consumers must handle the numeric tests and the `counter` form, which carries no `pointer`. Peer mail limits are named settings in the graph file (`peerMail.limits`) and in a SearchSpec run's inputs (`peerMailLimits`, beside `peerMailSends`); every limit in `DEFAULT_PEER_MAIL_LIMITS` is now off, and a limit of `0` (including `maxThreadDepth`) means unlimited, so a run that relied on the earlier defaults names its limits. A resumed run whose retried map item is followed only by journaled steps now settles at once instead of at the next heartbeat. A resume replays a failed map item from the journal once its map's join has committed, instead of running it again. A draw's `seed` may be a whole `${trigger.<name>}` slot, bound per run by `graphFromStored`, so per-run data stays out of a design's digest. Loader `seat` and `nodeSeats` overrides now reach maps item graph nodes and replica groups, and an unknown `nodeSeats` key is refused. Newly refused at load: a node budget larger than the pool, entries whose node budgets the pool cannot hold at once, an unknown key or an invalid subgraph under `graphs`, a draw into a gate, and a check node in an item graph beside a command check. A SearchSpec `code` or `fixed` run refuses a graph that carries its own `peerMail`. These constructs are proven by integration tests with scripted agents; no run with real models has used them yet.

Graph executors can bind a member-private shared log, observe live idle, write and token crossings, archive the team's publications, and cancel siblings when the owner accepts a result. Interrupted router-tools workers retain measured spend from completed replies.

A Sandbox partial provision (`PROFILE_FILES_MATERIALIZE_INTERRUPTED`, HTTP 502) now stops its turn as a platform-owned infrastructure failure. Runtime no longer resends the create key its deleted box spent, and the down settlement names the Sandbox code and status. A partial provision whose box still stands keeps its key. The box stands when the provider replayed it or its delete of the box failed, or when Runtime kept the environment at dispatch or could not destroy it. The turn is resent under that key, which replays the same box, as before.

Supervised runs honor a provider’s full quota reset or Retry-After during a budget pause and when the coordinator reopens a recorded wait. A steer can wake the remaining budget wait after the provider reset. A recorded retry ceiling survives a coordinator crash. An operator reopen renews the allowance for the stopped cause.

Recover a stalled retained provider stream from its last observed cursor after the exact result arrives. Runtime requires the replayed terminal evidence before marking the stream complete.

Confirming a released box no longer stops honouring the host's 503 Retry-After at a fixed 180 s, nor clamps one Retry-After to 60 s: both are now settings on `SupervisorOpts.retainedResume` (`retryBudgetMs`, `maxRetryAfterMs`), unlimited unless a caller sets them, so the run's own deadline ends the wait. `minRetryWaitMs` keeps its 1 s default so a Retry-After of 0 cannot loop on the shared Sandbox API. A retirement now names every answer, including a single one.

Name 13 per-call bounds as runtime limits a run's caller sets once: `supervise({ runtimeLimits })` or `withRuntimeLimits(limits, fn)` from `/kernel`. `RUNTIME_LIMITS` lists each kebab-case name, unit and default; a value is a number in the name's unit, `'unlimited'`, or `null` for the default. Unset limits keep today's values.

SearchSpec message channels now allow unlimited send attempts per worker by default. Pass a positive integer as `inputs.peerMailSends` to cap attempts for a run.

## 12.0.4

Preserve the authored JSON Schema on fresh native subscription turns so the provider can authenticate the selected profile and enforce the same schema after reconnecting.

Confirming a released box now asks the provider for one request per lookup (`retry: { attempts: 1 }`), so each 503 and its Retry-After reach Runtime's own bounded wait instead of being absorbed by the Sandbox SDK's retry. Requires `@tangle-network/agent-interface` 5.10.37 and `@tangle-network/sandbox` 1.0.780; a Tangle provider older than 5.0.24 refuses the `retry` option.

## 12.0.3

A retained create that never materializes now records, for each create attempt, the HTTP status, catalogued code, request id, Retry-After and redacted message, on `RetainedMaterializationTimeoutError.attempts` and on the journaled driver attempt (`DriverAttemptRecord.createAttempts`). Confirming a released box that the Sandbox answers with 503 and Retry-After now waits the named interval (clamped to 60 s, 180 s in total) before retiring the box, and the retirement detail lists each attempt.

Retain the Sandbox identity and verified staged input digest in the driver-owned receipt for each hosted graph check. The placement stays outside the output routed to other graph nodes.

## 12.0.2

A durable-writer call now fails only when the writer finishes no operation for its stall window (180 s, or `AGENT_RUNTIME_DURABLE_WRITER_STALL_MS`). A run no longer loses a driver attempt because its writes queued behind a slow but working disk.

Derive an omitted worker profile name from its node ID when reading an inline graph, including maps item graphs. Keep the stored graph and authored profile text intact.

Run provider-backed graph drivers with authored output schemas while retaining the exact authored policy and provider create profile.

## 12.0.1

Expose the read-only mode as `recordAgentProfileAssessment` and preserve the existing proposal API's signatures and return types.

Allow a host to record paired profile assessment on a verified zero-charge route while retaining missing billing facts and holding promotion.

## 12.0.0

Read an approved model roster from the owned Runtime journal with the exact worker and tree on each provider attempt. Existing single-model settlement and spend accounting remain compatible.

Qualify Runtime with the updated Eval bridge and current official SkillOpt source while retaining the existing Eval peer range.

Include the durable node streams recorded by graph workers when reading a saved run's trace. Prefer each worker's structured trace blob when one was captured.

Record that built-in graph checks dispatch no Runtime model. Graphs that mix command checks with agents retain the agents' served model identity for evaluation.

Retained provider workers can enforce a native JSON object schema authored on their agent profile. Runtime binds the schema when it creates the environment and settles the graph from the matching native receipt.

Set a graph's default child reservation with `perWorker`. The stored graph and its digest retain the reservation, and Runtime draws it from the existing graph budget.

Wait for cancelled parallel proposal calls to retain their cost receipts before returning a search failure. Report calls that remain unresolved after the bounded wait.

Send operationId and reason on sandbox session interrupt, and require sandbox ^1.0.757, whose interrupt options carry those fields.

Bind selected prompts, inline instructions, and skills to one authored graph node. Replace those text slots while keeping each case's parameterized tools, secret references, and other graph data intact.

Require Agent Eval ^2.0.29 so abort taxonomy and completion-verifier wrong-answer fixes are the consumer floor.

Require the Agent Interface peer that represents repository-local symbolic links when capturing and restoring exact candidate Git workspaces. The current Agent Eval peer range also drops compatibility with Eval 1 and older Eval 2 releases.

Pass exact keyless native model intent to environment providers, and retain unknown cost when that provider supplies no billing receipt.

Qualify the official optimizers against the current Agent Eval package and direct Python setup guidance to Agent Eval's maintained requirements.

Pier can execute an evaluator-owned task image identified by its digest and loaded through a private local Docker registry.

## 11.0.0

Publish the signed candidate documents, placement callback type, and paired and standalone search cell input types used by the protected execution APIs.

Run a registered trace analyst as a deterministic graph transition over retained tool evidence. A resumed flow reuses the committed findings and stops on an unresolved analyst attempt.

Use admitted Runtime experiment cells in Eval candidate search and adopt confirmed results from retained claims and receipts.

Run sealed code workspaces alongside exact profiles and Knowledge in bounded-output candidate experiments.

Candidate workspace snapshots can restore a shallow Git checkout in a fresh repository without fetching its missing history.

Bind candidate experiment execution ports to the verified preparation for each cell, so Pier can reuse the same paired experiment and receipt path.

Candidate execution adds standalone search cells alongside paired experiments. Custom executors and prepared-run consumers must match the execution format across `AgentCandidateExecutorPort`, `AgentCandidateExecutorRequest`, `AgentCandidateTaskExecution`, `PreparedAgentCandidateExecution` and `ExecutePreparedAgentCandidateOptions`. The default format remains `experiment`. Choose `search` for standalone cells and use the matching execution plan and materialization receipt. The exact-process executor factories expose `executeSearch` alongside the paired `execute` method. A placement callback can bind its transport after preparation verifies the candidate.

Exhaustive `RouteFlowEvent` consumers must handle the new `analysis-attempt` event emitted by registered trace analysis.

Run an admitted standalone search bundle through protected Runtime execution and reopen its independently graded receipt in Eval search.

Use one measured search for candidates that combine approved profile, code, and Knowledge changes. Each candidate retains its full bundle, parents, and held-out results.
Code approval covers a candidate workspace whose archive matches the verified Git tree. Other execution settings still require profile approval.

## 10.0.25

Retain redacted tool results, failures, timing, and call identities from canonical provider tool parts in durable graph traces.

Admit Runtime's nested flow coordinator without requiring a provider model. Every executable child still goes through the provider's model and profile checks.

Preserve a completed child flow's output when its native workers have no assignment verdict. The parent still applies its own completion check.

Read and materialize the exact AgentProfile of a node in an inline maps item graph.

Model prices from the Router catalog at d4b4719772 (committed 2026-11-30): 125 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

## 10.0.24

Bind external text optimizers to Runtime's candidate validation, evidence redaction, and search-ledger identity through `externalTextOptimizer`.

A give-up's `failure.providerCode` no longer carries Runtime's own error code: `DriverAttemptsExhaustedError` reported `validation`, its wrapper's agent-eval code, as the provider's. Sandbox's harness failure codes now name who must act ahead of their HTTP status: `EGRESS_REQUEST_REFUSED` is `request-rejected` owned by the platform (it read `credential-refused` owned by the caller), `EGRESS_DOMAIN_NOT_ALLOWED` is `request-rejected` owned by the caller, `TRANSPORT_LOST` is `transport` owned by the platform (it read `unknown`), and `context_length_exceeded` is `request-rejected` owned by the work. Retry classification is unchanged (#2821).

A settled pursuit can now be reopened with its workspace. The new `retainRestorePoint` option of `supervise`, `supervisePursuit` and `superviseGraphPursuit` makes a releasing settlement keep the root owner's newest checkpoint, its box and the owner's latest box, journaled `kept for reopen: restore point <id>`; a reopen continues in the kept box while the provider reports it running, else restores the checkpoint in a new one, and the caller ends what it keeps. Every release now deletes a box's newest checkpoint only with a box it destroys, and a restore never picks a checkpoint whose delete was sent, even unconfirmed, so a reopen is no longer refused with "Snapshot not found" after a delete the provider performed but could not attest.

Model prices from the Router's catalog stay current: a scheduled workflow copies the card every six hours and opens a pull request when it changes, a harness CLI id that drops its vendor's prefix is priced as the vendor's own id (the Kimi seat's `k3.1-pro`), the copy records its Router commit's date, and a release is prepared only from a copy at most three days old.

Model prices from the Router catalog at 836217bcf5 (committed 2026-11-29): 125 model ids priced, a harness CLI id priced as its vendor's own, and the copy's Router commit date recorded so a release is prepared only from a copy at most three days old.

## 10.0.23

Code improvement uses `budget.candidateConcurrency` to generate candidates in parallel in isolated worktrees, joins started generators on failure, and keeps proposal order stable.

Reflective profile search can produce several distinct candidate surfaces per priced proposal when `childrenPerProposal` requests it.

Native profile searches can reuse verified proposal and training records from earlier searches without exposing their final evaluations.

## 10.0.22

`report_blocked` on a name that is not one of the caller's coordination tools now says the coordinator cannot run it for the caller. If the name is a tool of the caller's own harness (`bash`, `read`, `edit` and the like), the reply tells the caller to run it again itself and to keep the exact command and its output in its pages or its turn's text. Before, the reply said no tool by that name was served to the caller, which told a worker that had just run its own `bash` that the tool did not exist.

## 10.0.21

A turn the caller aborts now reads its harness session before its environment is destroyed. The failure path used to pass the turn's own signal to the session read. The abort had already fired that signal, so the environment's `exec` refused the listing at once and the evidence row recorded `enumeration-failed`, even while the box still answered. The read now runs under its own bound when the source signal is already aborted, as the native capture path already does.

## 10.0.20

A turn whose fresh environment was created and then deleted before Runtime admitted it no longer ends its run. When Sandbox refuses the turn's create key with 409 `CREATION_RESULT_UNAVAILABLE` ("The keyed create's recorded project is unavailable; use a new key"), Runtime records the turn as abandoned and stopped, with nothing dispatched, and starts a new turn under a new key. Before, the refusal was classified terminal and the run settled failed with no model work, as when the Tangle provider deleted a box whose profile files failed to load.

## 10.0.19

A reopened or restarted run whose last turn was admitted for a kept environment, but never reached it, no longer replays that turn into a new environment once the kept one is lost or retired. Runtime closes the turn and starts a new one in a fresh environment restored from the newest checkpoint. Before, each attempt was refused with "retained run intent conflicts with replay material", and the run settled with no model work.

When `supervisePursuit` cannot journal or record a Runtime failure, its error now names both failures. The observer-completeness, failure-record and settle-record errors carry the Runtime failure's message and the refusal's, each with its cause chain, bounded and redacted; the `cause` is unchanged. Before, the message was only `supervisePursuit: Runtime failed and durable observer completeness could not be proven`, and a process log, which keeps only the message, lost both.

## 10.0.18

A root steer now ends an opted-in root's barren pause (`driverRetry.pauseRootStops`), as it already ended the root's stop pauses. The steered turn is told how long it actually waited. Before this, an operator's note to a root in its 60-minute barren pause waited out the full hour.

A retained execution the provider refused at admission (`request-rejected`) now settles its tokens as a known zero, at the root driver and at a worker. Before this, it settled `tokens.status: unknown`. A lost transport still settles as an unknown floor.

A run no longer continues in a kept environment its provider does not confirm running: when a reopened or restarted run, or a seat change, finds the owner's environment released but not destroyed and not running, Runtime journals it retired (`environment-teardown` with `retired: true`), never sends a seat or invocation back there, and continues in a new environment and harness session restored from the newest checkpoint, without the conversation. A seat asks for a native turn grant only when a retained environment remains to continue.

## 10.0.17

Interrupted graph command checks resume through their original check executor when the host supplies a model recovery backend.

A resume refused because its host is full (`HOST_SLOT_UNAVAILABLE`) is a capacity wait for the supervisor, not a `terminal-error` stop, even when an older controller answered it as a 500.

## 10.0.16

A graph with a small iteration budget can start a worker when one whole turn fits alongside the manager's reservation. The default per-worker allocation previously rounded a two-iteration graph down to zero worker turns.

The JSONL file lock behind `recordGraphRun`, `recordProfileRun`, the stored-graph check, the corpus append and the interactive delegation journal now waits up to 5000 ms for each live holder, instead of 5000 ms in total. A write queued behind other writers on a host with slow disk syncs is no longer refused with `journal file lock unavailable after 5000ms`.

Driver attempt journals and inspected terminal failures retain the provider’s request trace ID when it is available.

Graph inspection reads settled token totals and per-worker usage from the reconciled run result, including inference recorded by nested drivers.

`loadGraphFile` now refuses a `continuity: resume` edge whose target can run on a harness that opens a new conversation every turn (cli-bridge's ACP harnesses `acp`, `hermes` and `openclaw`, and every harness with no cli-bridge backend), even when the host supplies its own resuming `makeWorkerAgent`; such a graph loaded before. A resume route now resumes on the provider backend, the path a local CLI graph run takes: the resumed worker gets a new environment and continues the earlier worker's harness conversation, which cli-bridge keys by session id. The CLI therefore refuses an unresumable graph at load and at `--dry-run`, instead of partway through a run.

## 10.0.15

A retained run's materialization bound now ends when `provider.create` settles. Before, its timeout signal reached providers that keep their create input for the environment's life, such as the CLI Bridge, and aborted every turn still running when the bound passed, 120 s after create by default (#2756).

`tangle top` agent inspection now reads a provider-bound native transcript capture (`binding.kind: 'provider'` with its exact `controlRef`) against the node's environment materialization, instead of reporting it as a malformed Bridge binding with missing coverage.

## 10.0.14

A root opted into `driverRetry.pauseRootStops` now settles `budget-exhausted` at once when its spent token or known resource channel has nothing reserved, instead of pausing for a refund that cannot come; it still pauses while a live reservation could return budget.

## 10.0.13

A Sandbox create that its same key will be placed by later now waits within the run's deadline, the way a no-room refusal does, instead of ending the run as `repeated-failure` after three drives. Besides `CAPACITY_EXHAUSTED`, `HOST_PRESSURE`, `PLACEMENT_WARMING` and `PROVISIONING_PAUSED`, that covers the rest of the codes the Sandbox SDK resends for its 150 s deploy window (`INTERNAL_CREATE_PACED`, `INTERNAL_CREATE_PACING_UNAVAILABLE`, `IDEMPOTENT_CREATE_PROBE_FAILED`, `SANDBOX_TRANSFER_PENDING`), and `SANDBOX_CREATE_RECONCILING`, which Sandbox answers until its reconciler has resolved the key's earlier attempt and which the SDK never resends. A deadline that ends the wait settles the run `deadline`, with the refusal's code as the last attempt's `unavailableSignal`.

## 10.0.12

`AgentProfile.model.metadata.toolChoice: "none"` now runs without enabled tools and reaches both the buffered and streamed Router completion wires as `tool_choice: "none"` from `profileChatClient` and `profileOptimizerModelCall`, with no `tools` array; profiles without the declaration keep the identical request. A raw `extraBody.tool_choice` still flows unchanged on the plain body when no typed policy is set (its prior behavior), while the typed `none` stays canonical and cannot be weakened by conflicting extras. `auto` and `required` without tools are still refused, a request may restate (never change) the declared choice, and a profile-declared choice on a backend that cannot carry it is refused by name instead of silently dropped.

## 10.0.11

Runtime keeps reading an admitted execution while its first frame or next replay cursor is delayed. A running status response preserves the outstanding subscription so late frames can reach the journal.

`improve()` in method mode returns `searchHistories`: every search ledger behind the winner, closed and verified from its bytes, including each stage's ledger when the method was composed with agent-eval's `sequentialOptimizationMethod` or `scopedOptimizationMethod`. A stage that leaves its ledger open is refused with the error a single open ledger gets, naming the stage, and a stage ledger whose bytes no longer match its receipt is refused. `searchHistory` stays the method's own ledger. `searchHistories` is absent when any search behind the winner recorded no ledger, so its lineage is unknown.

Applications using agent-eval 2.x with Runtime need a Knowledge release that accepts that peer. Runtime qualifies the packed libraries together with Knowledge 23.0.7 on both supported Eval majors.

When repeated gateway errors interrupt observation of an admitted root execution, Runtime retries the same execution within the configured outage, retry and budget limits of a deadline-bound run.

## 10.0.10

Keep a coordinator available until it can read a receipted tool result, and retry its delivery when an observer loses the acknowledgement.

The agent-eval peer range is `^1.0.32 || ^2.0.0`, so an application can install agent-eval 2.0.0 beside Runtime without a peer conflict; Runtime builds, typechecks and passes its suite on either major. `improve()` in method mode refuses a `describeArtifact` set beside the method: agent-eval 2.0.0 hands such a hook to every method's optimizer, where it would reach GEPA or SkillOpt without the redaction and evaluation identity `officialGepa` and `officialSkillOpt` apply. Set it on the method instead. A free agent in a test fixture now records a known $0 call, which agent-eval 1.0.39 and later require for complete cost accounting.

Managers can require an explicit submission and continue unfinished delegated work within its original budget. An expired worker with no result reports failure to its parent. A worker that produces output as it exhausts its budget retains the completed turn for review. Its parent can see the overspend and whether a check accepted the work.

Provider executors can restore a supervised node from a checkpoint assigned to its Runtime identity. The execution record identifies the selected checkpoint even when siblings use the same AgentProfile.

The `agent-graphs`, `build-with-agent-runtime` and `profile-authoring` skills open by setting the bar (the best known result with its source, our number, a target that beats it, the mechanism and the outside check) and finish when that check shows the target met or the miss is explained, not when checks pass; the bundled `be-ambitious` snapshot follows the current canonical skill.

Keep stored manager graphs compatible with v10 consumers while preserving the optional explicit-submission policy through registry round trips.

## 10.0.9

The Sandbox provider adapter validates the execution profile after custom mapping. Candidate profile plans can still identify a retired harness in historical evidence.

Runtime now requires `@tangle-network/agent-interface` ^5.10.28 to satisfy the peer dependency of `@tangle-network/agent-profile-materialize` 1.1.139 during a strict npm install.

Graph file loading skips a Bridge seat that cannot materialize the node's prompt and tries the next signed-in preference. A dry run reports the refusal when no seat can execute the prompt.

The development suite exercises placement recovery with shorter SDK create and Runtime retry budgets. Release qualification runs the same tests with the default SDK and Runtime windows.

Clarify why a manager declined a submission and distinguish completion evaluations from the items checked.

## 10.0.8

The provider executor takes `capacityRetryWindowMs`: how long a retained execution waits for room after Sandbox refuses it placement (a 503 such as `CAPACITY_EXHAUSTED`) while it is acquired or observed, before the refusal counts as a failed attempt. The default stays 10 minutes, so every existing caller waits as before, and acquisition in a run with a deadline still waits until the deadline instead. A value that is not a non-negative number fails the executor's construction with a `ValidationError`, whatever the provider.

`runToolLoop` and `streamToolLoop` take `maxConcurrentToolCalls`: a caller that sets it above 1 runs up to that many of one model turn's tool calls at once. The default stays 1, so every existing caller still runs a turn's calls one at a time. Calls start in call order; results, `tool_result` yields and tool messages keep call order, and each `tool_progress` names its own call and streams before that call's result. Hook events stay one before and one after per call. `streamToolLoop` starts a call only while its consumer is reading, so at width 1 a call starts after the consumer has taken the previous call's result. A turn's first call always starts; once `maxCostUsd` is spent no later call starts, and the turn stops with `budget` after the calls already started settle. At width 1 that is the previous rule exactly, including a budget of 0, which still runs one call. When `costOf` throws, no further call starts and the loop rethrows once the calls already started settle. A consumer that stops reading `streamToolLoop` early (`break`, `return()` or a throw) starts none of the turn's queued calls, and the stream closes once the calls already started settle. Opt in only where a turn's calls do not depend on each other finishing first.

## 10.0.7

Raise the `@tangle-network/agent-interface` peer floor to ^5.10.27. Runtime depends on `@tangle-network/agent-profile-materialize` ^1.1.64, and materialize 1.1.127 (2026-11-17) raised its own Interface peer to ^5.10.27, so a consumer that met Runtime's old ^5.10.25 floor got an unmet peer once npm resolved the newest materialize; a strict-peer install refused it. The development pin, the workspace catalog and the release cohort move to Interface 5.10.27.

The tool loop's stuck-loop guard counts repeats across model turns only. Identical calls inside one model turn's parallel batch no longer stop the loop: each runs and the model reads every result, a tool error included, on its next turn. A model turn whose calls are the same set as the previous turn's counts once, and three such turns in a row still stop with `stuck-loop`. Both `runToolLoop` and `streamToolLoop` share the rule.

## 10.0.6

Run cancellation no longer blocks the event loop on the disk. New `cancelRunAsync` beside `cancelRun`, with the same admission, replay and conflict rules: the request file reaches disk on the durable writer whether or not the caller holds a run claim. Inside a run, the cancellation observer, the manager's turn boundary and the settle record write the acknowledgement on the durable writer under the run's claim; the abort itself is issued at once.

Allow flow graph map joins to run deterministic command checks over ordered item results, retain output artifacts and replay their receipts without a model turn. Do not invent an empty profile connections axis for graph nodes whose needs list is empty, so local CLI execution can admit them without dropping authored capabilities.

Preserve a map source's evidence before advancing its items, so resumed flow graphs can replay map-join repair routes without task-identity conflicts or repeating settled work. Honor a source route's stop before starting its map.

A Sandbox create refused because no host has room (`CAPACITY_EXHAUSTED`, `HOST_PRESSURE`, `PLACEMENT_WARMING`, `PROVISIONING_PAUSED`, the Sandbox SDK's capacity codes) no longer ends a run as `repeated-failure` after three drives. A retained manager waits for room inside the same drive and under the same create key, until the run's deadline when it has one and for ten minutes when it has none; the refusal is recognized by its code, not its message. On a run with a deadline, a placement refusal that reaches the driver pauses without the unchanged-cause ceiling, as rate limits do. When the deadline ends the wait, the run settles `deadline` and its last driver attempt records `classification: 'unavailable'`, the refusal's `unavailableSignal` and `stop: 'deadline'`, instead of a driver failure.

## 10.0.5

A retained start no longer ends the run at its first failed Sandbox create. When a create does not answer within the materialization bound, or Sandbox answers `OPERATION_FAILED`, it is tried again with the same idempotency key: three creates in all, with a short pause between them. The last failure still stops the driver, named.

Only steer admission (`writeWorkerSteerAsync`) sends an unclaimed write to the durable writer. Since 10.0.4 every unclaimed result-blob put, interactive binding, steer delivery claim and acknowledgement waited on the writer as well; they run inline again, as before 10.0.4, and a claimed one still runs on the writer without blocking the event loop.

Preserve failed graph runs' measured cost in designer history and tool results, and keep incomplete usage out of measured-cost replay comparisons.

Read bounded run evidence from the canonical node usage projection, including manager inference and incomplete-token flags; retain fresh-input and cache-completeness evidence in pursuit projections.

Retain observed fixed provider model IDs, including Claude Sonnet and Opus 4.6 and Claude Opus 5, as exact identities through provider execution, spawn journals, and Eval receipts. Recognition follows Eval's immutable-model policy, including Router month/day IDs such as `gpt-4-0613` and `deepseek-chat-v3-0324`, and Vertex `:date-<token>` IDs. `observedModelHasSnapshot('claude-sonnet-4-6')` now returns true. Keep the public `SnapshotKind` union unchanged; `canonicalObservedModelParts` reports fixed identities with optional `fixed: true`, a nonempty snapshot, and the unchanged provider id as `canonical`.

Fixed requests require the exact identity: an appended date or opaque token is a conflict, including `claude-sonnet-4-6-20261112` and `claude-sonnet-4-6@x`. Bridge turns, Router executor requests, Router Auto selections and profile chat client turns refuse those substitutions; missing provider observations remain unknown. Equivalent numeric date spellings still match, while a dated snapshot and an opaque token with the same date text (`gpt-4o-2024-08-06` and `gpt-4o@2024-08-06`) are different identities. An ISO, compact or month date suffix with no model name (`openai/-2024-08-06`) is no longer an identity: it matches no declared model and has no snapshot. A model-less Router `-MMDD` or Vertex `:date-<token>` id follows Eval's policy and is recorded as fixed.

Existing journals are not rewritten, but on replay their evidence can reduce differently: a bare fixed-model observation previously reduced as unknown can become known; a retained attempt mixing the bare fixed id with a different dated or opaque build now reduces as a conflict, which `superviseDispatch` refuses; a tree holding both a dated snapshot and an opaque token with the same date text, previously one known identity, now reduces as unknown with `provider-model-conflict`; a tree holding a bare fixed id beside a different identity reports `provider-model-conflict` instead of `provider-model-missing`, and its dispatch identity becomes mixed instead of unknown; and a dispatch refusal for an attempt mixing model bases lists each full canonical id instead of the bare base. This changes evidence interpretation, not the retained observations.

A provider JSON node now settles a final message that ends in a bare JSON object after prose, as the Bridge path does: when the message has no json fence, the last object that starts a line and ends the message is the answer, so of two bare objects the last one settles. Whole JSON and a fence that ends the message settle as before. An object or a json fence followed by more text stays refused with `RUNTIME_OUTPUT_FORMAT_INVALID`.

Retained execution observation now reports a failed exact-result read with its provider cause instead of claiming the stream outlived a result that never arrived. The existing retry and reconciliation behavior is unchanged.

Use one topology admission path for root and nested graphs, rejecting malformed delegation and analysis traversal limits before execution. Omitted limits keep the existing default.

Local OpenCode execution uses the shared model qualification rule, preserving the selected provider for nested model routes while leaving IDs already prefixed by that provider unchanged.

Parking no longer hands off a run whose root is still acting. A child's far seat wait parks the run only while the root sleeps in its own wait, or awaits its workers' events with no settlement handling (analysts, maps, route gates), tool receipt or lead message of its own in flight; the park then ends that event wait. A park whose journal write fails now ends the run on that failure instead of leaving its waits hanging. `acquireSandbox` treats a ready budget in which every create was refused as placement capacity: it pauses on the shared capacity schedule and tries again under the same name, up to three budgets. A box that came back and never ran still ends the acquire after one budget. Either miss throws an error carrying the canonical `failure: { kind: 'capacity', code: 'sandbox_acquire_timeout' }`, which the supervise driver classifies `unavailable`, with the last refusal in its message and `cause`.

## 10.0.4

Steer admission, delivery claims, steer acknowledgements and worker interactive bindings no longer block the event loop on the disk: they run on the durable writer whether or not a run claim is held. New `writeWorkerSteerAsync` beside `writeWorkerSteer`, with the same admission, replay and conflict rules.

## 10.0.3

A supervised run's claimed run-directory writes (result blobs, journal appends, stream files, lock acquisition and release) run on one durable-writer thread instead of the caller's event loop, with the same fence, ordering and fsync before acknowledgement; on a saturated disk the coordinator's event loop no longer blocks on its own writes. A write the writer does not answer within 180 s fails without stopping the writer; a writer that dies fails every waiting and later write and is not replaced; nothing falls back to writing on the caller's thread. The writer starts from `durable-writer-thread.js` beside Runtime's built code, so a tool that bundles Runtime again must emit `src/durable/durable-writer-thread.ts` as `durable-writer-thread.js` (or `.mjs`) beside its bundle; without it, claimed writes fail naming the missing file.

## 10.0.2

On the Bridge transport, a turn whose usage frame carries only a producer estimate (`cost_known: false` with `estimated_cost`) now reports that estimate as `spent.usdEstimated`, inside `usd` and with `usdKnown: false`, as the provider path does; the producer's estimate replaces Runtime's catalog price for that turn instead of adding to it.

The kernel entry exports `profileBridgeWireModel`, the `harness/provider/model` string Runtime sends to cli-bridge for a profile, so a caller that talks to cli-bridge itself sends the same model, including for a provider named like its harness (`opencode/opencode/glm-5.3-flash-free`).

A spawn that names no budget reserves at most what the pool can admit: when its default slice does not fit, each short channel is lowered to the pool's free plus held amount instead of refusing. With one worker slot the default slice is the whole pool, so the second node of a `maps` item flow (for example a reader, then its verify) was refused once the first had spent from the item's `itemBudget`. A spawn that names its budget keeps the refusal.

Retained provider observation checks a replayed frame against its first copy with a native SHA-256 of the frame's JSON instead of an RFC 8785 digest per frame, so a coordinator reading hundreds of MB of frames a minute keeps its event loop.

## 10.0.1

Provider executors select file output from `outputFile` alone; `ProviderExecutorOptions.outputFormat` stays `'json'` as in 10.0.0.

A restarted coordinator reconnects an in-flight file-mode owner turn to its original native run instead of refusing it before any result; file custody still holds the source until that turn's own durable result.

A provider's subscription refusal keeps the producer's structured remedy (`cause`, `fix`, `harness`, `provider`) on the settled child's `failure.remediation`, as Runtime's own Bridge transport already did; the remedy is never read from message text.

Add opt-in provider file output that retains the original invocation's immutable regular-file publication with its submitted metadata through the existing evidence and result writers. The `@tangle-network/agent-interface` peer floor rises to 5.10.25, the first release with the file-output policy and retained-file publication schemas.

A retained execution whose exact result settles before the provider's terminal frame now waits the 100 ms tail window from the later of the last frame and the result. The native run's own time before its finish frame no longer uses up the window, so a terminal frame that arrives one provider read after the result is read instead of failing the run with "retained provider stream remained open after its exact result".

Hold a driver to the quota reset a Sandbox turn reports. When the opencode adapter types an exhausted plan window (`provider_quota_exhausted` with `resetAt`, as Z.ai's GLM plan prints it), Sandbox's `AgentRunOutcome.resetAt` now reaches the retry: the driver waits once until the reset instead of re-entering every five minutes (34 attempts per node on a recorded 5-hour cap). A reset more than six hours away keeps the hourly probe.

## 10.0.0

A cancelled or settled run releases every level of its tree at once, under one deadline, so its teardown ends within about one destroy wait (90 s) instead of one wait per level and retry pass. The default `teardownConfirmMs` is now 90000 and counts from the first release. An environment whose provider refuses deletion under a retention hold (409 `RETENTION_HOLD`, or an HTTP refusal naming the hold) is asked once, stays kept as evidence, is reported in `teardownUnconfirmed[].kept` rather than in `environments` for a sweeper, and is never reconnected to again by that process.

Record the served model a CLI Bridge provider reports. A provider-backed turn that carries no platform `effectiveBackend` now reads the stream's `provider_model` and `provider_models` with the bridge path's rule: a different model is an identity conflict, the request's own wire id and a model without a snapshot are not recorded, and a snapshot-bearing match becomes the attempt's provider evidence. Before this change such a turn settled with no observation (`provider-model-missing`), so reflection refused it. The chunk `model` field is not read, because CLI Bridge run-event replay and one-shot retained deltas set it to the literal `cli-bridge` (cli-bridge `src/routes/runs.ts`); revisit this rule once a CLI Bridge release sends the served model there.

Graph-consumer cohort: 16 public type changes since 9.0.16. Code that only calls these APIs mostly compiles unchanged; code that reads the widened results, switches on `kind`, wraps the overloaded function or constructs the changed objects must adapt as listed.

`@tangle-network/agent-runtime`:
- `ImproveSearchOptions` no longer omits `finalEvidence`: it now accepts `finalEvidence?: FinalEvidencePolicy` (Eval's shared final-evidence policy). Existing options compile; pass a policy to bind the final test split to the search identity.
- `ImproveSearchResult` adds `finalEvidence?: FinalEvidenceUse`, the final-data reservation and exposure, present when a policy was supplied. Nothing to change unless you pass a policy.
- `RunKnowledgeImprovementJobOptions.runSupervised` is now `SupervisedKnowledgeUpdateOptions['runSupervised']`: Runtime passes a fourth argument, `context?: { root, goal }`, the exact isolated update workspace. A custom runner should use that root instead of inferring it from the task text. `onMeasurement` measurements add `supervisedSpent.tokensKnown?: boolean`; absent means token completeness is unknown.

`@tangle-network/agent-runtime/durable`:
- `runEvidence(runDir)`: each `nodes[]` entry's `node`, `settled` and `tokens` were always present (possibly `undefined`); they are now optional and absent when unknown. Read them as optional; `'node' in entry` is false for an unlabelled node.

`@tangle-network/agent-runtime/intelligence`:
- `AgentProfileImprovementMethodOptions` was `ImproveMethodOptions` without `agent`, `executionRef`, `findings` and `surface`; it is now that or the same cut of `ImproveSearchOptions`, so `improvement` can name a native search method. Code that reads its fields must first check whether `method` is a native search (`kind: 'search'`, built with `searchMethod`).
- `ProposeAgentProfileImprovementResult.improvement` was `ImproveMethodResult`; it is now `ImproveMethodResult | ImproveSearchResult`. Narrow on `improvement.mode` (`'method'` or `'search'`) before reading method-only fields.
- `proposeAgentProfileImprovement` options add `modelBinding?` (a static binding or a function resolved once on the frozen baseline and candidate profiles) and `allowIncomplete?: false`. A second overload takes `RecordAgentProfileImprovementOptions` (`allowIncomplete: true`, whose `executor.measure` returns a recorded run receipt) and resolves to the result, `ProposeAgentProfileImprovementIncompleteResult` or `ProposeAgentProfileImprovementHeldResult`. Existing calls select the first overload; a wrapper or mock typed as `typeof proposeAgentProfileImprovement` must provide both.

`@tangle-network/agent-runtime/kernel`:
- `BoundHarnessSession` and `HarnessFileBinding` keep the same members but are now re-exported from `@tangle-network/harness-sessions` (a new `^1.0.13` dependency) instead of being declared by Runtime. Structural use is unchanged.
- `HarnessTranscriptBinding.kind` was `'bridge'`; it is now `'bridge' | 'provider'`, and the binding adds optional `controlRef` (required for provider captures) and `nativeSessionIds` (the ordered retry roots). An exhaustive switch on `kind` needs a `provider` arm.
- `ProviderWorkspaceCaptureProvenance`: `sessions[].nativeStore.entries[]` adds `contentOmitted?: 'harness-install' | 'harness-cache'`. Such an entry's bytes were deliberately not retained; do not count it as missing evidence.
- `readBoundHarnessSessions` input adds optional `nativeSessionIds`: several root sessions, at most 1,000, distinct, and including `nativeSessionId`. Its file and session types are the harness-sessions types above, and the family walk now runs in harness-sessions under Runtime's archive path policy.
- `captureBoundHarnessTranscript` takes the same new `nativeSessionIds` and the new binding, and throws `Native capture binding is incomplete` when `binding.nativeSessionIds` (default `[binding.nativeSessionId]`) differs from `nativeSessionIds` (default `[nativeSessionId]`). Pass the same root list in both.

`@tangle-network/agent-runtime/kernel` and `@tangle-network/agent-runtime/mcp`:
- `CoordinationEvent`: the `route` event's union is unchanged in source, but it is now the exported `RouteFlowEvent` (from `/kernel`), so the type is referenced by name. No code change; import `RouteFlowEvent` instead of re-deriving it.

`@tangle-network/agent-runtime/tui`:
- `SupervisorView.lastRoute` is still `Extract<RouteFlowEvent, { kind: 'stopped' | 'unrouted' }>` in source; it now references the exported `RouteFlowEvent`. No code change.

Mount an authenticated bridge driver's coordination MCP the way a provider driver does: the attachment carries a `secret-ref` Authorization header for `AGENT_RUNTIME_COORDINATION_TOKEN`, and the bearer travels in the request `env`, which CLI Bridge lifts into memory before it records the run. A jailed Bridge now routes the coordination call through its host relay instead of refusing the plain-string header with HTTP 501. A Bridge backend whose MCP config is not private refuses an authenticated coordination attachment instead of writing the bearer into it; an unauthenticated listener still mounts with no header.

Raise the `@tangle-network/agent-eval` peer floor to ^1.0.32: 1.0.31 is the first Eval release with the shared final-evidence policy (`captureFinalEvidencePolicy`, `prepareSearchFinalEvidence`) that native search now binds to its search identity, and 1.0.32 is the first whose run reader takes a native capture's attempt from its `execution-evidence` row, where Runtime now writes it. The development pin, the workspace catalog and the release cohort move to Eval 1.0.32.

Raise the `@tangle-network/agent-interface` peer floor to ^5.10.24 and declare `@tangle-network/harness-sessions` ^1.0.13 as a direct dependency: 5.10.24 is the first Interface release with the profile-improvement model binding and recorded-receipt contracts this release uses, and harness-sessions 1.0.13 is the first with the bounded native-family reader Runtime now delegates to. Development pins and the release cohort move to Interface 5.10.24.

Verify the requested graph digest and its actual canonical content on registry read. Missing files remain unavailable; corruption and read errors refuse instead of returning an unrelated compiled graph or silently starting fresh work. Reuse this same identity check when retaining an existing immutable revision, including observed graphs.

Read and materialize an exact node-owned inline graph profile through the kernel, preserving unrelated graph data and refusing shared or unresolved profile sources.

Expose existing measured Knowledge pair and finalized code-tree capture for candidate staging, and allow explicitly deferred code search to reach the independent canonical proposal experiment without claiming a search promotion.

Pass the exact isolated Knowledge update root and goal to custom supervised execution hosts without requiring them to parse task text; preserve existing callback compatibility and readiness checks. Preserve token completeness alongside the observed supervised usage subtotals.

Forward native Bridge transcripts through root and nested managers, await final capture before settlement, and retain every Bridge manager attempt with its exact input and explicit capture failures in the execution evidence journal. A cancelled run waits, within the transcript settle bound, for its driver's transcript record before it returns. Transcript records hold content only; the `execution-evidence` row carries the optional `attemptId` that names the exact attempt, so equal evidence keeps one content address. Add `readHarnessTranscriptSessions` to verify a complete native family against the exact Runtime node and attempt before downstream learning consumes it.

Refuse reserved `.agent-home` paths in candidate workspace snapshots and archive restoration, including tracked and force-added Git files that bypass ignore rules. Unselected ignored native homes remain excluded. This does not redact existing Git history or caller-configured homes with other names.

Accept the shared final-evidence policy on native profile search. Reserve final data before development, bind the policy to the durable search identity, record exact sealed-candidate exposure before test dispatch, and return its receipt. Only the identical recorded claim plan may resume already-exposed final evidence; a new adaptive search must use fresh data. Route native search through the canonical profile-improvement hold and proposal lifecycle, applying the same final-test partition and scenario freshness checks as external methods.

Export the existing observed-model normalization, snapshot and declared-model matching helpers from the kernel entrypoint so retained-run consumers can interpret authoritative served identity without copying model policy. No provider observation is inferred from an authored model. Existing snapshot and alias rules are unchanged.

Opt-in incomplete profile proposals retain a normal search/preparation hold with the exact owner search result and CostLedger summary when no final comparison can be measured. Complete legacy callers retain early refusal. The measured proposal entrypoint keeps analyst diagnostics out of machine-readable stdout.

Expose the existing flow spawn profile derivation for retained delivered route traversals, including edge directives and entry-session continuity. Execution and inspection share the same transform; arbitrary product authorization callbacks remain outside the derivation contract.

Extend the existing profile proposal lifecycle with exact per-arm model binding and opt-in incomplete measurement holds, preserving the complete result contract and refusing proposal or activation when accounting evidence is unavailable.

Add an exact provider-native transcript capture seam that runs after admitted execution termination and before source teardown. Retain each provider invocation's actual input, output, capture receipt and execution identity before continuing, preserve source custody after incomplete capture or persistence failure (a capture refused because the provider offers no retained run for the execution owes no custody: it records `capture-failed` and teardown proceeds), and keep failed latest manager captures explicit. Child settlements now retain the same attempt-bound evidence used by the native rollout reader. Retain every observed native retry family and original file attribution, and journal a successful capture repair at release without re-running the agent. Record provider-declared credential, harness-install, and harness-cache omissions without confusing them with missing transcript files. Providers without an exact native export remain explicitly incomplete.

Allow provider executors to retain attested native transcripts through the existing trusted host capture callback after exact terminal identity checks, including retained recovery; preserve the environment-reader default when absent.

Retain exact provider dispatch and supervisor node provenance on environment transcript captures, including failed turns and final release reads. Native session identity and full coverage remain unknown when the provider has not attested them.

Omit unavailable node labels, settled output, and token usage from runEvidence instead of returning undefined-valued properties. Failed and interrupted run summaries now remain canonical JSON inputs for immutable dataset admission without inventing output or zero usage.

Reuse the harness-sessions bounded native-family verifier through the existing Runtime entrypoint, preserving archive path policy, cancellation and validation error identity.

## 9.0.16

Continue a supervised retained owner whose last committed turn failed. After a restart its first drive still surfaces that failure once; the next drive, in the same process or after a later restart, dispatches a new turn instead of replaying the same committed result again. A committed successful turn is still restored, never run again, and its spend is counted once.

## 9.0.15

Continue retained provider leaves in their existing environment and native session after a producer-typed transport loss, preserving committed work, spend, cancellation and the original budget and deadline. Caller failures and untyped timeout diagnostics keep their existing stop policy.

## 9.0.14

Keep observing the original retained execution when a quiet-interval status read confirms it is still running; preserve caller cancellation and exact terminal-result authority.

Record the actual scope budget on child-settlement observer events after nested lease refresh, preserving free, reserved, committed and unknown usage across durable journal reopen. The `agent.child` event timestamp is the budget observation time; `payload.settledAt` retains the canonical terminal time.

## 9.0.13

Recognize Chinese Coding Plan exhausted-window refusals as subscription usage limits so seat chains advance. Structured producer reset hints continue to own the hold time; plain rate limits remain distinct.

Add reusable delegated local CPU accounting sessions to isolated checks, with protected workload-tree cgroup counters and explicit unavailable evidence.

Compose fixed-case identity and ABBA CPU measurements through the existing checker and Eval Student-t intervals, retaining every call and reporting unavailable precision or cleanup as unknown.

## 9.0.12

Run-level provider-model evidence accepts dated served snapshots such as `claude-sonnet-4-5-20250929` through the parser the bridge recorder uses, so a bridge run that served a dated model reports `known` instead of `provider-model-missing`.

## 9.0.11

Retained provider acquisition backs off through explicit retry-later capacity refusals before charging a failed driver attempt, preserving the same environment and execution identity and honoring cancellation.

Expose optional trusted local command wall time and byte-preserving stdout/stderr capture on isolated check results, with capture-limit completeness explicit.

Nonretryable SDK refusals stop sandbox acquisition and retained-reader retries. Caller authentication and authorization refusals also stop unchanged retained-reader retries while preserving the unresolved execution for recovery after authority is repaired.

Child tool preflight uses the resolver's declared vocabulary instead of the parent's grants, so valid per-node grants can differ. Resolvers without a vocabulary retain the child's serve-time check.

`spawn_worker` refuses a child profile granting a coordination tool the child would not be served (a name outside the coordination verbs and the run's declared `servesToolNames` vocabulary for `resolveSupervisorTools`), naming it and the served list, before the spawn is journaled or a sandbox exists; the same key then admits the corrected profile. A resolver that declares no vocabulary is unpredictable at spawn time, so the child's own serve-time check decides as before.

## 9.0.10

Retain declared graph-check files through the host's artifact store on success and failure, with secret redaction, complete capture receipts and explicit recovery custody when capture is incomplete. Pass event data through canonical GRAPH_INPUT files bound to the run's resume identity.

Export the portable graph need schema alongside the graph file schema so clients can validate provider bindings and generated API documentation resolves GraphFileNeed.

Graph files can select provider accounts and narrow tool capabilities through portable needs, retaining host-owned connection resolution and refusing grants outside the host binding.

## 9.0.9

Reopening a settled subscription run rebinds its last non-exhausted account without demanding a native credential switch on its retired environment.

## 9.0.8

A manager's retained environment release waits up to 5 minutes for its destroys instead of a fixed 30 s, and starts all of an owner's destroys together under that one deadline. A destroy that outlasts the wait keeps running and the owner's next release joins it, instead of reconnecting to a box being removed (which failed with `HTTP 503 ... project_deprovisioning`). A failed destroy, or one in flight for 15 minutes, is asked again at the next release, where an absent environment confirms it. No native stop is sent to a box whose delete is in flight. Retention and checkpoint holds are unchanged.

## 9.0.7

The per-receipt token grant stop counts a driver's committed spend (its own and its settled children's), not its children's open reservations. A parent whose child reserved its remaining grant, such as a child spawned without a budget, is no longer cancelled and failed mid-turn: its turn runs to its boundary, where the existing budget check ends the drive without a failure. A node whose committed spend reaches its grant is still cut within one usage receipt, and its spend into reservations it handed out is bounded by the turn it happens in.

## 9.0.6

The development pins move with it: `@tangle-network/sandbox` 1.0.376, whose types carry agent-interface 5.10.23's `exo` harness, and one deduplicated copy of each in the lockfile.

Publishes 9.0.5's rate-limit hold. The 9.0.5 tag never reached npm: its packed-consumer check resolved `@tangle-network/agent-profile-materialize` 1.1.103, published a minute before, whose `@tangle-network/agent-interface` peer floor ^5.10.23 refused the 5.10.22 development pin. Runtime source and its published ranges are unchanged.

## 9.0.5

A rate-limited or overloaded driver (429, 529, `rate_limit_*`, and Z.ai GLM's bare rate-limit text) no longer ends as `repeated-failure`: a finished turn the upstream refused for rate pauses with the doubling capacity wait until the upstream answers, the budget or the deadline. Credential and placement refusals, and an in-doubt execution the upstream keeps refusing, still settle after three unchanged drives.

## 9.0.4

A settled owner deletes its restore-point checkpoints instead of keeping them as "uncaptured", so a nested manager whose workers' boxes are destroyed settles with its teardown confirmed. A nested owner's environment destroy that failed is asked again at settlement, and its unconfirmed receipt names the provider's error. A descendant that only keeps a box as evidence no longer marks its manager's teardown unconfirmed; the kept box stays named in `teardownUnconfirmed[].kept`.

`skills/profile-authoring/SKILL.md` is the procedure only, 7,492 of 17,241 bytes; harness tool ids, Runtime verbs, the starting leaf and method detail move to `references/`, which the skill names with when to read each.

A retained execution whose exact-result read fails (for example a Sandbox result replay that times out after 30 s) keeps observing its open stream and reads the result again, instead of failing at once with "retained provider stream remained open after its exact result".

A retained execution reconnects to the same execution through a planned host-agent restart (Sandbox 503 `HOST_AGENT_RESTARTING`) for up to 3 minutes instead of failing "lost its transport; status in doubt".

A root steer the manager reads in its own journal is acknowledged `delivered` at the read, so a turn that later fails no longer reports it `not_live`; a root steer queued while the root is stop-paused carries `pausedOn` (`stop`, and `tokensLeft` when tokens are capped) on its acknowledgement at once.

A worker's token grant is enforced inside its turn: after each usage receipt, a driver node whose charged tokens (input − cacheRead + output) plus its children's open reservations reach its grant is stopped through its budget stop. A retained provider run is cancelled at once, so it overspends by at most one receipt; bridge and non-retained provider turns still end at their turn boundary, and a harness that reports usage only when its turn ends is bounded by that turn. Settlement now exposes `ownSpent` on each tree node (its own work, without descendants; `spent` stays the subtree its grant bounds) and `spentSplit: { root, children }` on the result, each counting every node once. An unknown token sample no longer pins a nested node's reservation at its cap minus reported spend: unknown token counts stay a lower bound, so a settled node's grant returns to its parent.

## 9.0.3

A box check whose process log stream ends before its exit event reads the output the box retains again, within the check's timeout, and settles on the real exit instead of `refused`.

## 9.0.2

A box check whose command the box cannot start (Sandbox's `Command setup failed (identity, cwd or exec)` spawn refusal, which replaced the exit-127 `process-supervisor: exec failed` stderr) settles `refused` with that message as its diagnostic and stderr, and its box is deleted rather than kept as an unsettled recovery source.

A graph check node may set `runtime: docker | firecracker`; under `checkPlacement` its box create sends it as Sandbox's `runtime` field, and an absent `runtime` sends none. `IsolatedCheckBox.runtime` carries it, and the Sandbox peer floor is 1.0.265, the first SDK that sends the field.

## 9.0.1

A JSON-output provider turn that ended before its event stream was wholly read now settles failed with `RUNTIME_OUTPUT_FORMAT_INVALID` instead of staying a pending retained execution, so the next attempt runs a fresh execution rather than re-reading the same stream until the driver's attempts run out.

A provider JSON node whose final message ends with one fenced JSON block (```json or bare ```) settles that block; bare JSON settles unchanged, and any text after the fence stays refused with RUNTIME_OUTPUT_FORMAT_INVALID.

Public agent turns now report failed executor outcomes while retaining their output, spend, and outcome metadata. In-place and worktree CLI runs mark unreported dollar cost as unknown instead of measured zero.

## 9.0.0

`SpawnPrior` (`@tangle-network/agent-runtime/kernel`) gains the arm `{ state: 'recovered'; priorId }`: a resumed scope's first keyed spawn of a live child its resume recovered returns that child instead of refusing it as `duplicate-key`. An exhaustive match on `prior.state` must handle `'recovered'`; every other consumer compiles unchanged. 8.0.4 below was prepared with this change as a patch and never published, because release admission classes the new arm as a break over 8.0.1; its entries ship in 9.0.0.

## 8.0.4

Add `runEvidence(runDir | runId, bounds)` to `/durable`: per-node outcome, settled JSON, last tool calls, final assistant message and tokens from a `superviseGraphPursuit` run directory, ANSI-free, with every cap a parameter and a whole-result cap on serialized size that truncates instead of throwing. Add `setGraphStrings(graphText, map)` and `readGraphStrings(graphText)` to `/kernel`: rewrite only the named nodes' `profile.prompt.systemPrompt` (or `appendSystemPrompt`) in a graph's YAML, across flow, quoted, `|` and `>-` scalars, and refuse any write whose prompt-masked graph or read-back strings differ.

`parking` now works for a hosted run with a SQL `runContext` and no `runDir`: the journal's `run-parked` event is the durable record and `parking.json` is written only with a `runDir`. A run whose every live node, children included, waits on a seat reset at least `SEAT_PARK_MIN_MS` (5 min) away rejects with `RunParkedError(runId, { reason: 'seat-wait', since, wakeAt })` instead of holding its worker; resuming before `wakeAt` rejects again at once, and resuming after it rechecks the seat chain and continues. A seat reset nearer than 5 min is now slept through in place, for a root as for a child.

A resumed scope's first keyed spawn of a live child that the resume recovered now returns that child (`prior.state: 'recovered'`) instead of refusing it as `duplicate-key`, so a resumed route flow continues with its in-flight entry worker. A second spawn of the same live key is still `duplicate-key`.

`@tangle-network/agent-profile-materialize` is required at `^1.1.64`. Its 1.1.63 recorded every file it wrote under `.agent-profile-written/` in the candidate profile staging root, so `prepareAgentCandidateExecution` refused every candidate with "profile workspace staging files, modes, or bytes do not match the signed profile plan" in any install that resolved it (the Runtime's own lockfile held 1.1.62). 1.1.64 applies a candidate plan with `reject` and writes only the plan's files; the floor keeps a consumer from resolving 1.1.63.

## 8.0.3

A root driver's second attempt is no longer refused "scope owner materialization changed mid-run: resources" when only the applied resources it observed moved; like the execution instance, they are a per-attempt observation, and the attempt binds to the run's committed receipt.

The code-mode engine dependency `@earendil-works/pi-codemode` moves from 1.4.0 to 1.5.0.

## 8.0.2

`report_blocked` resolves its probe target only through the caller's granted tools: a tool the grant does not serve is refused (`unknown-tool`) instead of falling back to the full coordination verb list, so the probe can never run an ungranted coordination verb.

## 8.0.1

A profile that declares a Claude family alias (`opus`, `sonnet`, `haiku`) accepts the concrete model of that family that the bridge serves, such as `claude-opus-5-5`; any other provider or family substitution still fails the turn.

Adopt the current dependency cohort, including the compatible Profile update, refresh its proposal fixture, and exercise lifecycle-enabled strict consumers with explicit routed provider configuration.

## 8.0.0

`ProfileMaterializationReceipt` now requires `resources` when `status` is `known`. Consumers that construct these receipts must provide `MaterializedResources`: the observed resource values and their provenance, or `{ status: 'unknown', reason: '...' }` when no resource observation is available.

## 7.0.5

A control poll reads only new steer, cancel, and spawn-journal bytes. A quiet poll no longer rereads every worker and the whole journal.

Preserve SearchSpec flow admission when its compiler supplies continuation options, including the original gate and root-driver refusals.

## 7.0.4

Authored and stored graphs retain an explicit portable continuation policy for harness-driven roots, including checked replay and content identity.

## 7.0.3

7.0.1 failed its Publish typecheck (#2475) and 7.0.2 failed the qualify suite: the `graph-check-nodes` assertion lacked the `secrets` that #2469 declared. The runtime code of 7.0.2 ships unchanged.

## 7.0.2

Graph check nodes in boxes run in the run owner's account: `RunGraphOptions.checkPlacement` is a `GraphCheckPlacement` whose `builderAccounts` is optional, the cross-account refusal stays with declared-check judges, secrets resolve only from the placement `env` (a record, or an async resolver called before each box run), and a check node's optional `resources` size a box with a durable home. Every resolved secret value in a check node's output becomes `[redacted:NAME]` before it reaches the receipt, the run's output or downstream `$GRAPH_EVIDENCE`.

- `agent-runtime-mcp` serves a run directory's committed root stream through the `events_*` tools when `MCP_ENABLE_EVENTS=1` and `AGENT_RUNTIME_EVENTS_ROOT_STREAM=<runDir>`: the sequence is the line's own `seq`, which continues across drive attempts and processes, each record carries its `attempt`, a torn tail is never served, and the digest chain lets an observer detect rewritten history at its cursor. Removes the internal `submitAgentImprovementProposal` body left behind when its export was removed.

## 7.0.1

An unjudged check tells a barren root to end its turn. Own long work still waits inside the turn.

A subscription seat with no receipt stays unpriced. No catalog estimate is written onto it.

A provider root woken into a new harness session in its retained environment keeps its coordination tools. The environment is reloaded by id, and that handle holds none of the create input that carried the runtime MCP attachments, so a turn into a continued environment now restates the create-time `runtimeAttachments.mcp`.

Materialization receipts now record the applied box sizes (`resources`) the created environment reported through its observation — with provenance (`origin`, `observedAt`) — or an explicit unknown naming why, never the create request. Bridge spawn admission reads the host executor's capacity gate from `GET /health` when the bridge reports it, so a spawn that would wait on the host semaphore and die as capacity is refused up front with the counters in the signal. Spawn admission settles exactly once, and provider `environmentReader` documents sidecar handling.

A cancelled run stops starting checkpoint deletes, lookups, and capture-fork cleanup when its signal aborts.

A retained run whose harness was SIGKILLed releases that execution before the next dispatch, so the replacement is admitted.

Flow graphs gain check nodes (`{ id, check: { command, timeoutMs?, environment?, egress?, secrets? } }`): Runtime runs the command instead of an agent and settles `{ pass, exitCode, output, json }`, with evidence at `$GRAPH_EVIDENCE/<nodeId>.json`, journaled receipts, and box placement through `RunGraphOptions.checkPlacement`. Graph files and stored graphs gain `workspace: cwd | fresh`, resolved by `graphWorkspace`.

Retained native inventory digests written as bare hex are admitted (runs no longer skip every file as unverifiable), and a root stream receipt now carries `subagentSessionIds`, the subagent sessions the harness's own `task` tool results named (#1264).

A retained owner keeps its box when the final native session copy is incomplete (`nativeStore` not complete, or an `over_bound:` / `store_file_` reason) and journals `environment-teardown` with `destroyed: false` and that reason. Process I/O or event-log gaps alone still allow release to destroy the box.

A retained run that stays at intent past the materialization bound fails with that stage instead of retrying the create with no environment.

- `spawn_worker` accepts an optional `resources` request (`cpu`, `memoryMb`, `diskMb`, `gpu`) that sizes a provider worker's create over `defaults.resources`; the provider backend's `maxWorkerResources` is the ceiling, and a request above it (or with no ceiling) is refused before any create, naming the ceiling (#1277).
- `fileEscalateQuestion(runDir, runId)` writes each `ask_parent` question to `questions/<id>.json` under the run, so an out-of-process observer can read it and answer with a root `writeWorkerSteer` (#1165).

- `spawn_worker` admits `successorOf` for a worker that is still live, so a director that revises a stalled worker keeps the lineage on the `spawned` event; `successor-live` is no longer a refusal (#1588).
- An AgentGraph `delegates` edge may start at any node that holds the spawn tool: the nested supervisor spawns only its own edges' targets, and the ledger row records the real `from` (#1774).
- A buffered Router completion whose usage reports no cost takes the exact `x-tangle-cost-usd` charge, so router workers settle with known USD; a router-tools graph worker may declare the caller tools its backend supplies (`AgentProfile.tools`) (#1587).
- A graph analyst node on a backend is no longer graded by the worker's deliverable check or the backend `validator`: an analyst that attacks the worker's output settles ungraded (#1775).
- A manager whose profile declares coordination tools the run does not serve is refused with every unserved name, and the served list, in one error before its harness runs a turn (#1219).

A settled record's `tree` and `spendGaps` read the whole spawn forest, so a nested driver's grandchildren appear in `tree.nodes` and stay nameable in `spendGaps` (`#1189`).

- `scope.spawn` refuses a not-yet-executable profile with every missing field named in one rejection (`harness`, `model.default`, `model.provider`) instead of one field per call, and the `spawn_worker` tool description states the required execution fields (#1329).
- A retained-run read that receives a gateway HTML error page (a Cloudflare 502) is classified as a transport failure carrying the HTTP status and a bounded excerpt, not a provider contract violation (#1203).
- Driver-attempt records carry the deepest cause's redacted, frame-bounded stack, so a failure the messages alone cannot place still names its throw site; redaction runs per line, so a credential on the message line cannot erase the frames (#2347).
- An unconfirmed checkpoint cleanup journals and settles with its reason — the provider's acknowledgement status or the delete's error text (#1594).

A broken stream keeps the tokens its live events carried and the remainder that arrived only on the exact result. The iteration count stays the provider invocation and is marked unknown when that remainder is non-zero.

The live graph viewer keeps serving when the host has no inotify watches left (ENOSPC) instead of ending the run it views; it falls back to its reconcile interval.

A retained worker whose provider returns a different session settles down and keeps its environment, so the same key can be replaced with spawn_worker.

## 7.0.0

`reconcileUnconfirmedTeardowns` reads a settled run's unconfirmed environments by id and deletes only the ones the provider still holds. It returns confirmed, deleted, and unknown sets, and it refuses a live directory lock or a run with no settle record.

Record usable token lower bounds with explicit unknown-attempt counts, requested models and observed provider models. The settle reader can project usage from preserved journals without rewriting the sealed result.

CoordinationEvent includes the tool-timing event. Consumers with exhaustive coordination event switches must handle this variant. SupervisedResult retains its established union arms and adds optional measured usage; requested models and token lower bounds are available without guessing missing receipts.

Keep conservative budget reservations out of terminal measured usage and validate settlement receipts and totals before publication. Missing usage and provider identity remain explicitly unknown.

`agent-runtime-top` tells an empty workspace how to open a supervise run directory: `--web --root` on the directory that holds `observer.jsonl` or `spawn-journal.jsonl`.

## Unreleased

`profileChatClient` and `profileOptimizerModelCall` forward optional caller request headers on every Router turn. Runtime's content-type, authorization, idempotency-key, and x-correlation-id keep precedence.

Every coordination tool call records server receive time, handler duration, and response size as a record-only `tool-timing` row in the coordination log.

## 6.0.8

Preserve identity discovery from historical partial events while validating full event identities atomically in the public journal reader.

Read historical kindless spawn-journal envelopes and let read-only projections explicitly skip malformed physical rows with `readSpawnJournal(runDir, { invalid: 'skip' })`, preserving strict defaults and atomic groups.

## 6.0.7

Isolated checks can retain an explicit bounded list of evaluator output files through the existing artifact port before cleanup. Receipts bind verified file references to the exact delivered input digest and preserve failed-command outputs. Incomplete retention returns typed per-file reasons and private recovery custody; box custody requires a confirmed native stop. The checker does not resume retained sources, extend box lifetimes, or change cleanup for callers that do not request outputs.

## 6.0.6

Resume stalled retained event reads from the last observed cursor within the same driver attempt. Advancing cursors permit further replay; an unchanged cursor stays bounded. Preserve the original execution and exact-result authority without redispatching work.

## 6.0.5

A release publishes only after its seven upstream contracts pass on the qualified archive, as an `evidence` job inside `Publish`; the local release gate no longer runs them a second time.

Stop unchanged driver failures at the retry loop's ceiling even when the root pauses or the provider reports unavailable capacity. Compare the underlying cause across observation wrappers and pending-invocation replacement; changed text, code or progress earns another retry. Settlements preserve the original error, supplied producer failure and unresolved execution cause.

## 6.0.4

Release verification distinguishes readable journal bytes from acknowledged child publication before checking keyed MCP result delivery, preserving exact output and once-only execution and joins.

## 6.0.3

Preserve Runtime failure classification and bounded provider codes in MCP tool error data without exposing command diagnostics or changing JSON-RPC error codes. The existing test command now builds and checks types and lint before the full suite; release qualification reuses that complete source check.

## 6.0.2

Qualify upstream contracts with the SDK declared by the exact Runtime archive and verify all seven contracts before tagging. Local candidate evidence remains distinct from tagged release attestation.

## 6.0.1

Remove `ProviderWorkspaceRetentionPort`, `SandboxEvidenceRetentionPort` and their client writer configuration/cleanup callbacks, carrying the unpublished major change forward. Stop local retained subscriptions without cancelling execution or exact-result reads. Qualify the exact packed consumer before publication and bootstrap upstream evidence with the repository package-manager pin in an owned workspace.

## 6.0.0

Commit child completion and structured failure before manager delivery, while preserving ordered, exactly-once results and unresolved retained custody. Fresh children reserve current funds; recovered invocations queue against actual settlements. Durable admission receipts anchor every child deadline to its original grant, and confirmed cleanup is recorded even for children cancelled before execution. Returning managers join admitted descendants without aborting their work.

Finished managers begin retained-resource release after their parent terminal receipt commits. Sidecar interruptions use the platform EXECUTION_INTERRUPTED signal rather than restart prose.

Seat-paused managers release their working slot and unused allocation, preserve descendant and unresolved provider liabilities, and reacquire funds before continuing under the original grant deadline. Run-state readers preserve typed root failures even when the root has no tree node. Release tagging admits the exact immutable qualifier tag in its existing restricted runner group.

Require the Sandbox SDK carrier that preserves typed work failures through exact-result reads. Driver attempts retain validated producer failure kind, code and reset hints. Checked deliveries received between manager turns reset barren progress without treating unassessed reports as checked work. Silent retained observations remain bounded even when the provider reports its exact invocation live; that invocation stays pending for reconciliation.

Remove `ProviderWorkspaceRetentionPort`, `SandboxEvidenceRetentionPort` and their client writer configuration and cleanup callbacks. Platform native Intelligence sessions and retained workspaces own capture; historical receipts and archive readers remain readable. Runtime exports live model, tool and steering spans through its existing OTLP exporter, starts one stream per executing node, and emits execution admission hooks only after their durable acknowledgement. Acknowledged driver outcomes carry typed failures and the actual kernel attempt identity when known; execution spans preserve attempt timing without counting another model call or measured spend.

## 5.0.0

A pending file-backed cancellation uses an available matching provider control to release prior resources without starting a turn. Partial workspace captures stay retained and report unconfirmed cleanup; complete captures require an actual teardown receipt before cancellation acknowledges clean settlement. Retained observation also keeps reading after slow consumer persistence, so a ready interaction is not mistaken for provider silence.

A file-backed cancellation before execution keeps the standard root model evidence explicitly unknown with no observed attempts, preserving the supervision result contract.

Spawn preflight follows the actual manager or leaf execution owner, preserving credential intent for caller-owned native materializers while retaining Runtime executor validation. A subscription quota refusal advances an available maintained seat chain before applying a seat-specific reset; the chain owns its exhausted-seat wait, bounded by the run's deadline and cancellation. A pending durable cancellation settles before native transport or model credential admission, retaining unconfirmed custody for prior resources until cleanup evidence proves otherwise.

Budget token and iteration ceilings are optional; omitted channels reserve no capacity while measured spend remains conserved. Runtime provides committed journal and run-state readers. Unused experimental worker-spawn retry APIs are removed; use the existing driver attempt policy. Publication accepts trusted, tree-bound local qualification while preserving exact-archive admission, provenance and registry verification. Live HTTP snapshots retain file changes arriving during another run's read. Runtime preserves the paired Interface and Provider failure contracts through execution outcomes and retry decisions, including structured capacity reset hints.

## 4.0.0

Adds `workspace-checkpoint-refused` to the exported `SpawnEvent` union so checkpoint failures retain the provider's refusal. Consumers with exhaustive journal-event switches must handle this event before upgrading.

Capacity whose reset cannot fit the run's deadline settles with the existing deadline stop, preserving the published attempt-stop contract and waking its parent without another pause.

## 3.0.46

A usage-limit seat switch no longer ends a run. An owner with no checkpoint capture now deletes its oldest superseded checkpoint when a provider refuses a newer one, such as under a plan's snapshot limit, and asks once more; refusals are journaled as `workspace-checkpoint-refused`. A switch that still has no checkpoint journals `seat-paused` with its `detail` and rechecks every two minutes, and a move to a seat on the same box no longer needs one.

## 3.0.45

A failed coordination credential renewal no longer stops the run. It retries with the same token, paced by the platform's `Retry-After` or a backoff capped at 60 s, re-reading the secret's revision because Sandbox stores a value before it re-keys holders. The old bearer stays valid to its own expiry and the token a failed attempt stored stays valid for any holder that applied it; a bearer that outlives its lease while a renewal is open is refused instead of ending the run. A retained row that a resume cannot re-key yet stays for the next attempt.

Worker admission decides more at spawn. An in-box runtime restart (`EXECUTION_INTERRUPTED`, or the sidecar's restart text) is an infra failure in the one platform-failure table, so it no longer counts toward the 2-attempt deterministic stop. A capacity pause reads the provider error's structured `resetAt` instead of message text, and a reset after the run's deadline stops the driver with the new typed stop `quota-unavailable` (an opted-in root pauses on it); `DriverAttemptStop` gains that member. The default per-worker share divides the reservable pool by `workerSlots` when slots are set (a quarter only without them), so slots, not the budget ledger, set how many children run at once. A live child's own `deadlineMs` counts from its budget and slot grant, not its spawn. Runtime's model-control check (unknown `model.metadata` keys, an ambiguous `maxTokens`) runs in the spawn preflight, so `spawn_worker` refuses such a profile as `unprovisionable-profile` before any reservation or box.

## 3.0.44

A driver attempt's `error`, a settlement's reason and a give-up message now name each member of an `AggregateError` (`name: message`, one level deep). On Discovery smoke setup-smoke-b736069f a worker's record read only `coordination binding and cleanup failed`; the binding failure and the cleanup failure behind it were lost.

The spawn pre-flight now judges the profile the provider will receive. With provider-tangle 5.0.10's create verdict, it refused every worker that declared `seats` or `agent_runtime_coordination_*` tools, so managers stripped their workers' tools until a spawn passed (canary-chain-20261104q through v).

## 3.0.43

One attempt policy for drivers. A `transient` failure now has a kind, read from typed fields on its causes in one table (`transientFailureKind`) and recorded as `failureKind` on each failed `driver-attempt` record: `infra` when a cause carries HTTP 408 or 5xx (including a harness's printed `status code <n>`), a transport errno or undici code, or a timeout, network or abort error; `deterministic` otherwise. A deterministic failure that repeats with nothing gained (same first cause under any pending-reconciliation wrapper, ids and timestamps blanked) stops with `repeated-failure` at the second attempt, at every depth: a nested agent settles `down` with the error, and an opted-in root (`pauseRootStops`) pauses with its alarm row. A nested agent's infra failure stops at 10 alike over 5 minutes; a root waits out its outage window. Progress, a changed failure, a content-filter refusal (its own 8-in-a-row bound) or an abandonable pending invocation (its own `pending-unresolved` bound) leave the policy as before. Replaying the 4,453 failed attempts of the week to 2026-11-04, the policy cuts them by 74%.

## 3.0.42

A nested manager whose harness turns end failed with the same error and gain nothing now stops with `repeated-failure` at the third such turn, with no 5-minute window, and settles `down` naming the error, so its parent's next wake carries it within seconds of the third failure. Failures compare by text and code with ids and timestamps blanked; a failure whose text or code changes, or an attempt that made progress, starts the count again. On Discovery run us-legal-exploits-20261103b, manager s1 retried one refused turn for 2 hours over 71 attempts.

## 3.0.41

A capacity refusal (`upstream_unavailable`, `provider_quota_exhausted` or HTTP 429) on a retained reconciliation's exact-result read pauses the driver instead of counting toward `pending-unresolved`. A retained owner's reconciliation resumes after the replay position its last `driver-attempt` record carries (new optional `DriverAttemptRecord.observed`), reading only new frames, also after a restart.

## 3.0.40

JSONL appends (spawn journal, observer, coordination log, corpus, stored-graph-check) now fsync after the run fence on the thread pool, not on the event loop inside it. An append still resolves only once its bytes are durable, while a live supervisor keeps reading its root stream during the commit wait (#2362, #2378). Pair it with agent-eval 1.0.19, whose lock owner records skip their own fsync.

## 3.0.39

No consumer change. 3.0.38 was tagged but never published: five release tests still required 3.0.37's retired failure past 1,024 frames after an exact result. This release carries the changes of 3.0.37 and 3.0.38.

## 3.0.38

`observe_agent` reads a settled worker's own `outRef`, the content address its settlement event names, as well as the `subtree.results` ones. On Discovery run canary-chain-20261103e the root passed the outRef from its worker's settlement and got `unknown-result`; it had to observe by `workerId` instead. The refusal for any other digest now names what it accepts.

3.0.37 was tagged but never reached npm: its qualify job failed `pnpm run lint` on `src/tui/top-web.ts`, now formatted. 3.0.38 carries its change.

## 3.0.37

A retained turn whose exact result has settled returns that result: frames past 1,024 after it are not read, and the result records incomplete observation instead of failing `unobservable`. Ten failures in a row over 5 minutes, without progress, that leave invocations pending for one cause now stop the driver `pending-unresolved` with that cause, whether or not their abandonments were confirmed and inside the outage window too.

## 3.0.36

`observe_agent` no longer teaches `outputPath: ["content"]` for every worker: its description says the settled artifact is what the worker submitted (often a plain string), else its provider result, to omit `outputPath` to read it whole, and that `["content"]` applies to a provider result. A path that does not resolve now names itself, the step it stopped on and what the artifact is there (`the artifact at [] is a string`, or an object's fields), and says to omit `outputPath`. On Discovery run canary-chain-20261103b the root asked two submitted results, the strings "9592" and "8392", for `["content"]` and received only `outputPath does not identify a retained field`.

## 3.0.35

The MCP server serves `events_subscribe`, `events_fetch`, `events_ack` and `events_unsubscribe` over a wired event source: an idempotent-by-key subscription lifecycle on the native observer journal with at-least-once delivery until acknowledged, digest-chain page verification, lazy expiry that carries the unacknowledged cursor through a same-key resubscribe, sliding expiry for actively reconnecting consumers, and acknowledgements bounded by the journal high-watermark. `agent-runtime-mcp` serves the tools read-only over one pursuit's durable journal (`MCP_ENABLE_EVENTS=1` with `AGENT_RUNTIME_EVENTS_JOURNAL`); an absent journal file is a valid empty journal, and cross-pursuit aggregation stays with the host platform. No scheduler, trigger or second event authority is introduced.

## 3.0.34

A nested manager whose turns fail with the same harness refusal and gain nothing now stops with `repeated-failure` at the existing bound (10 attempts over 5 minutes) and settles `down` naming the refusal. The streak compares a harness refusal by its text, so the copy the stream codes (`AGENT_EXECUTION_FAILED`) and the uncoded copy the exact result returns count as one failure, and a timed-out reconciliation between two refusals neither counts nor resets it. On Discovery run us-legal-exploits-20261103b, manager s1 retried `reasoning_effort "medium" is not supported for model "deepseek-v4.1-flash"` 26 times in a row, never 10 alike, and failed 71 attempts over 2 hours.

`@tangle-network/agent-runtime/mcp` exports the types `createMcpServer`'s `eventSource` and `eventSubscriptionStore` options name: `McpEventSource`, `McpEventRecord`, `EventSubscriptionStore` and `EventSubscription`.

## 3.0.33

The MCP server serves `events_subscribe`, `events_fetch`, `events_ack` and `events_unsubscribe` over a wired event source: an idempotent-by-key subscription lifecycle on the native observer journal with at-least-once delivery until acknowledged, digest-chain page verification, lazy expiry that carries the unacknowledged cursor through a same-key resubscribe, sliding expiry for actively reconnecting consumers, and acknowledgements bounded by the journal high-watermark. `agent-runtime-mcp` serves the tools read-only over one pursuit's durable journal (`MCP_ENABLE_EVENTS=1` with `AGENT_RUNTIME_EVENTS_JOURNAL`); an absent journal file is a valid empty journal, and cross-pursuit aggregation stays with the host platform.

## 3.0.32

A retained turn whose stream and exact result stop answering settles pending once its run status read fails, outlasts 60 seconds, or finds the run ended, instead of waiting forever.

## 3.0.31

A steer a manager reads in `read_journal` is delivered to that attempt, so `submit_result` is no longer refused with `open-work` for steers it already read. `EventBus` gains an optional `take(seq)`.

## 3.0.30

A worker's journal `progress` rows now publish on a leading-edge one-second window, and `awaiting-result` rows always publish (#2340). Each row is a fsynced journal append, so a row per stream frame held a GLM critic's stream to about 10 frames per second on a slow disk; its finished turn fell 1,024 frames behind its exact result and settled down (#2339). `scope.progress(id)` still sees every event's running total.

## 3.0.29

The root stream, and each node stream, now makes at most one fenced write per second under load (#2337). The first line after a quiet second still reaches disk when the event loop turns. It used to take the run's fsynced mutation lock for every line, and in 3.0.28 (#2332) for every event-loop turn, which still meant one upstream page of about 24 lines per fence. On Discovery runs whose run directory sits on a busy SMR drive, fences took 150 ms median and 1.8 s at p90. The relay drained 2.5 events/s per line (us-legal-exploits-20261103a) and about 20/s per turn (us-legal-exploits-20261103b), while the model streamed about 210 reasoning deltas/s, so the supervisor fell minutes behind its box with its main thread in disk wait. A process kill now loses at most the last second. A lost claim is still thrown to the next `append`, `beginAttempt` or `close`.

## 3.0.28

A `maps` edge's `graph` item flow and a manager's `run_graph` subtask now resolve their edge directives against the `registry` passed to `runGraph`, the same registry the starting graph uses. Before, they resolved only against the seeded kernel registry, so an item flow whose directives were registered on the caller's registry refused its first spawn ("prompt registry: no entry for …"). `SuperviseOptions.promptRegistry` carries that registry; `runGraph` sets it.

## 3.0.27

Runtime 3.0.26 was tagged but not published: its release tests ran against Sandbox SDK 1.0.194, whose `SandboxError` model (1.0.191+) builds refusals differently, and three nested-owner refusal tests failed. Runtime's development Sandbox is now 1.0.190, the last release with the earlier error model whose types carry the Agent Interface 5.10.16 harnesses. This release carries 3.0.26's change: a seat stage's `credentialSource` is that stage's credential intent.

## 3.0.26

A seat stage's `credentialSource` (Agent Interface 5.10.16) is now that stage's credential intent: a stage that names one runs on a profile whose `model.metadata.credentialSource` says so, live and when the journal rebuilds the stage's profile on recovery; a stage that names none inherits the profile's. Every stage used to inherit the pool's intent, so on Discovery canary setup-smoke-ad744553 the keyless opencode stage after an exhausted Fable stage carried `subscription` into its managed environment, and its first turn failed "Tangle turn credential source differs from its environment". Runtime now requires Agent Interface ^5.10.16.

## 3.0.25

A retained turn whose exact result agent-provider-tangle refuses with `TangleCredentialCapacityError` (`provider_quota_exhausted`, 429, the Sandbox sidecar's `rate_limit_event rejected`) now commits as a failed turn coded `provider_quota_exhausted`, and a harness turn with that code is a subscription usage limit. The seat chain ends that seat's segment with `usage-limit`, selects the next seat or stage, and pauses to the chain's reset when none has room; a manager without seats pauses as for any capacity refusal. The refusal used to read as an execution needing reconciliation and was retried as transient about every 32 s: on Discovery run magnetar-rust-sandbox-20261102a children retried rejected Claude seats 1,360 times. A seat-paused manager now writes one `seat-paused` row and one `paused` event per distinct reset, never rechecks before the reset, and ends its wait when its scope aborts; one pause on that run was written 2,382 times. The unused, never-exported OpenAI tools projection of the delegation MCP tools is removed.

## 3.0.24

Under `reservationPolicy.ownerShare`, a manager's own turns now spend its share first, so its children can reserve the rest of its budget. The kept share used to stay whole however much of it the manager had already spent, so the manager's turns came out of its team's part: on Discovery run magnetar-rust-sandbox-20261101b two managers' teams stopped growing and seven workers settled `down` as `budget-exhausted` ("tokens requested 500000, free 371739", then "free 0"). A resumed manager counts its journaled turns against its share (`BudgetPoolRestore.owner`).

## 3.0.23

A manager's coordination public endpoint preflight that times out, loses its socket, or answers 408, 429 or 5xx is now an unavailable-upstream wait (`unavailableSignal: 'coordination-unreachable'`): the manager runs the check in its driver loop, pauses and re-enters within the run's deadline, budget and cancellation, instead of settling down before its first attempt. A 4xx, a TLS refusal or another server's answer stays terminal. The check's timeout is the listener's own `requestTimeoutMs` instead of at most 10 s. Source: Discovery run magnetar-rust-sandbox-20261101b, nodes :s2:s2 and :s1:s1.

Sandbox's typed placement refusals `CAPACITY_EXHAUSTED`, `HOST_PRESSURE` and `PROVISIONING_PAUSED` are unavailable codes by themselves: a create or dispatch refused with one pauses and re-enters within the run's deadline, budget and cancellation whatever status rides with it, and its attempt carries the code as `unavailableSignal` (for example `capacity_exhausted`, where a 503 used to read `http-503`).

## 3.0.22

A Sandbox create refused with 409 `NO_HOST_FITS_SHAPE` for a shape that fits (`its room is held placeable on <sku>`, no exceeded dimension) is now a capacity wait: the driver pauses and retries within the run's deadline, budget and cancellation, with `unavailableSignal: 'host-room-held'`, instead of settling down at its first attempt. A `NO_HOST_FITS_SHAPE` that names an exceeded dimension stays terminal. Source: Discovery run magnetar-rust-sandbox-20261101a, nodes :s1:s1, :s1:s3, :s5 and :s6:s1.

## 3.0.21

A profile that mounts one file twice is no longer retried as a lost transport. Sandbox's untyped `Duplicate profile file target` refusal now reads as a provisioning refusal: the request was refused before it ran, the driver stops at that attempt, and the parent's wake names the file. On Discovery run magnetar-rust-sandbox-20261031h, managers s0, s1 and s2 mounted `inputs/commission.md` and `/home/agent/inputs/commission.md`, one target since Sandbox SDK 1.0.157, and retried this refusal on every turn after their first.

## 3.0.20

A profile file the box refuses to replace is no longer retried as a lost transport. Sandbox's typed `PROFILE_FILE_CONFLICT` (HTTP 409), and the untyped `Refusing to replace existing profile file` refusal it sends before that type ships, now read as a provisioning refusal: the request was refused before it ran, the driver stops at that attempt, and the parent's wake names the file. On Discovery run magnetar-rust-sandbox-20261031g, managers s0 and s1 retried this refusal on every turn after their first.

## 3.0.19

A model provider's content-filter refusal is retried again, because the filter does not refuse one prompt every time: on Discovery run magnetar-rust-sandbox-20261031f, agents passed after up to 6 refusals in a row, and the root passed on a later attempt. 3.0.17 made the first refusal terminal, which would have ended 4 of those 6 agents and the whole run. The 8th consecutive refusal of one agent (any other outcome resets the count) now stops it with `repeated-failure` and `refused by the model provider's content filter`, inside the transient-outage window too. A nested manager settles `down` and its parent is woken with that reason. A root with `driverRetry.pauseRootStops` pauses with the refusal on its `paused` row and re-enters. A root without it ends with the reason in its error.

## 3.0.18

A coordination credential renewal keeps the replaced bearer valid until its own expiry instead of revoking it when the provider acknowledges the new one, so a manager whose environment never picked up the renewal keeps its coordination tools. A signed bearer that arrives expired stops the manager with `coordination credential expired in its holder: no renewal reached it` in the run's continuation, and a manager stopped by its coordination server now carries that server's reason as `continuation.stopReason`.

## 3.0.17

A model provider's content-filter refusal is terminal for the turn's prompt: the driver never resends it. Codex reports the refusal only as text ("This content was flagged for possible …") under the generic `AGENT_EXECUTION_FAILED` code, so it was classified transient and retried with the identical prompt. The agent now settles failed at its first attempt with `refused by the model provider's content filter` in its stop reason, and a nested manager's parent is woken with that reason so the lead can reword or re-scope the task. On Discovery run magnetar-rust-sandbox-20261031f two workers resent one refused prompt 6 and 5 times.

## 3.0.16

A nested manager no longer retries a deterministic refusal without bound. The Sandbox SDK's `INVALID_CAPABILITY_DOCUMENT` refusal (sent as HTTP 502) is a schema rejection: before dispatch it is a refused request and ends the manager at its first attempt, after admission a provider contract violation. A nested manager whose same transient failure repeats without progress stops with `repeated-failure` at the repeated-failure count and window (10 attempts over 5 minutes), inside the transient-outage window too, and settles `down` with that failure when it never got past its intent. The root still waits an outage out. On Discovery run institutional-compiler-20261031c, managers s14 and s15 retried a refused capability document 44 and 40 times.

## 3.0.15

A nested manager whose last own turn committed a failed result now settles `down` with that failure instead of holding its slot open as `nested-recovery` pending until a resume, so its parent and the run page see a failed agent rather than one still running.

## 3.0.14

A manager whose seat chain is exhausted no longer keeps its retained sandbox running while it waits for a seat. Before the pause, Runtime checkpoints the workspace and destroys the box. The drive after the pause starts a new environment restored from that checkpoint. A box without a verified checkpoint newer than its last turn, or whose capture is incomplete, is kept as before. On Discovery run magnetar-rust-sandbox-20261031b, the resume found every seat of four managers exhausted until 11-04 and paused them, and their 8 vCPU / 16 GiB boxes kept running.

## 3.0.13

An accepted `submit_result` no longer cancels the manager's retained turn at once. The harness has `ACCEPTED_RESULT_GRACE_MS` to end the turn itself, so the turn's usage is reported and metered; a turn still running at the end of the grace is cancelled as before. Codex reports a turn's token usage only when the turn ends, and on Discovery run magnetar-rust-sandbox-20261031b every accepted Codex worker, cancelled about a second after its submission, metered `tokensKnown: false` after hours of work. A `stop` or a stop rule still cancels at once.

## 3.0.12

Release admission compares an interface's call signature part by part, so an optional argument member added to a callable type such as `DriveHarness` asks for a patch, not a major.

Provider-backed workers (`createExecutor({ backend: 'provider' })`, Tangle Sandbox) now record the platform's `effectiveBackend` model as the turn's provider evidence, so a metered turn journals `providerModel.status: "known"` with the served model id instead of `provider-model-missing`; a served model other than the declared one journals `provider-model-conflict`.

Lifecycle fixes from Discovery run magnetar-rust-sandbox-20261031b (Runtime 3.0.5).

- `spawn_worker` is fenced like `submit_result`: a spawn still reading by-path resources out of the manager's sandbox when the fence elapses answers with a receipt instead of a transport 504, a retried identical spawn joins it, and the worker reaches the manager in its next wake. Five spawns on that run answered 504 while their workers started.
- A completed manager releases the retained executions of the workers its completion aborted together with its own environment, so their harnesses stop and their sandboxes are destroyed, or receipted as kept, when the manager finishes rather than at the run's settlement. Six aborted workers on that run kept their running sandboxes for the hours the run went on and the cell ran out of host capacity.

A root that opts into stop pauses pauses again when a turn ends with its pool spent and workers still running, as it did before 3.0.11's hold: its pause answers a steer and re-asks admission. Other managers keep holding for their running workers, and the events that arrive during that hold now reach the turn a refund buys instead of being dropped, and that turn starts on the wake that brought the refund rather than the next one.

## 3.0.11

A manager that ends its turn with workers still running now holds for them even when its own pool can buy no further turn. Before, the spent pool refused the wait and the driver completed, aborting every running worker as `driver completed` with its work unretained (six of fifteen agents in Discovery run magnetar-rust-sandbox-20261031b, at iteration 0, after their leads metered 2.9M and 6.8M tokens of one Codex turn against 250k pools). The hold spends nothing: the workers keep the reservations the pool already granted, a settlement's refund may still buy the next turn, and otherwise the manager completes with their results once nothing is open. A passed deadline still ends the wait.

Keep retained admission stable across private credential rotation while preserving exact historical replay. Complete missing private-turn profile and harness fields after admission so reconstructed SDK handles can resume without changing the original intent or caller conflict checks.

Declare the Sandbox SDK dependency as a caret floor (`^1.0.128`) in the workspace catalog, as every other first-party dependency is. The exact pin reached the packed `@tangle-network/agent-bench` manifest and release admission refused it (`publishes exact first-party version pins`), which failed the 3.0.9 and 3.0.10 publications before npm.

## 3.0.10

Qualify canonical coordination custody against the public Sandbox SDK and Provider with one shared SDK selection for Runtime and its benchmarks.

Pass canonical proxy-secret declarations unchanged through provider adapters and retained identity. Providers with fenced secret stores protect per-run coordination outside create env through finite issuer policy, renewable host-held leases, acknowledged proxy rekey and owned cleanup; loopback uses isolated per-turn delivery. Providers without that store retain their previous env/reference delivery, and older Tangle forwarders inherit TTL from the stored issuer policy.

Require Sandbox SDK ^1.0.111 for its public finite-lifetime owner and canonical HTTP carrier, and Agent Interface ^5.10.9 for the maintained canonical policy contract. Older root SDKs such as 1.0.73 lack the required lifetime export; compatible older provider/client-port instances retain prior delivery inside the updated root dependency cohort.

Ship the existing Sandbox UI viewer assets inside Runtime so the default web viewer works without installing the unrelated component dependency graph.

Keep a resumed turn's retained intent identical to its first dispatch by binding runtime secret names instead of bearer values, and carry the harness and profile on the isolated backend so profile-digest checks pass after recovery.

## 3.0.9

Point shared-box spend diagnostics at the maintained tangle-ops CLI.

Include the safe object key in S3 private CAS refusals so failed evidence reads identify the object that needs attention.

## 3.0.8

Use the published Sandbox UI3 viewer assets with shared clock/status owners and explicit UTC message timestamps in the default web CLI.

Recognize a later version floor on an existing optional peer as a breaking release, preserving optional feature dependencies.

## 3.0.7

Batch trusted candidate directory checks without changing signed deadlines, path validation, or cleanup; release the maintained Sandbox default viewer assets.

## 3.0.6

Use the maintained Sandbox UI assets for the default `agent-runtime-top --web` viewer. Explicit asset directories remain supported.

## 3.0.5

Deliver protected stored-secret declarations through provider adapters with complete retained custody identity, and retire qualification that required the obsolete proxy-binding refusal.

## 3.0.4

Keep the benchmark workspace on Runtime's selected Sandbox SDK and check its public client types in the normal typecheck gate.

## 3.0.3

Forward stored host bindings and authored proxy declarations through provider adapters, preserve their full retained execution identity and keep unsupported raw candidate custody explicit.

## 3.0.2

Allow the existing verified streaming workspace materializer to select manifest paths without buffering selected files or restoring the rest of the tree. Every archived file and the complete canonical archive still pass verification before any destination is published. Discovery Lab can replace its historical capture extractor with this owner.

## 3.0.1

Retire the mocked transcript test that treated normalized provider tool events as proof of native capture. The viewer correctly reports unavailable native evidence alongside those events; actual process, integrity and replay coverage remains unchanged.

## 3.0.0

Preserve node materialization across retries and project authorized later-seat receipts beside their new attempt bindings.

Native inspection has two named output compatibility changes. `HarnessTranscriptUnavailableReason` now includes `capture-failed`: exhaustive reason switches and maps must handle attempted capture that failed, retaining the independent task result. `TopJournalEvent.kind` now includes `materialized`, `seat-materialized` and `execution-bound`: exhaustive event switches and maps must handle these evidence events without assuming spend or status fields. Later seat receipts update projected materialization, and execution bindings are checked against the current attempt. Existing executor implementations keep the same required result keys. SQL `readSnapshot` remains optional and callers may feature-detect it. Graph YAML, task profiles and storage formats need no migration.

Provider-backed graphs decode exact final-message JSON while retaining the full provider evidence and native execution outcome.

Document public inspection projections and expose their referenced types so API reference generation and consumer declarations agree.

Expose the existing RunCancellationReason through the kernel entry for original retained-leaf terminal cleanup with explicit cancellation provenance.

Require verified public archive bytes before reporting Runtime or Bench publication served, with read-only verification separated from npm authority.

Preserve complete retained event replay when the exact result arrives before its first network frame; qualify SQL recovery with actual provider processes.

Expose verified native inspection through the existing web viewer transport and reuse the canonical supervisor projection for SQL-backed run owners.

Share one immutable SQL journal, blob and coordination snapshot per inspection while independent inspections refresh without acquiring ownership.

Stop original retained leaf executions before capture and release when resuming an expired or already-cancelled run; preserve sources whose exact stop cannot be confirmed.

## 2.3.14

Run the unchanged uncertain-create recovery suite in the existing serial test project. A retained parallel run recorded 396ms from child provision admission to its successful create record, exceeding the fixture's 250ms SDK deadline; all cases, assertions, budgets and timeouts remain unchanged.

## 2.3.13

Format the custom subscription-driver integration proof for the repository lint gate so package qualification can complete. All execution and admission assertions remain unchanged.

## 2.3.12

Allow caller-owned `driveHarness` and `resolveDriveHarness` execution to retain authored subscription seats without an unused Runtime seat selector. Runtime-managed drivers still require `selectSeat` before execution.

## 2.3.11

Allow explicitly delegated retained interactive control within private local Runtime state without replacing an attached terminal's provider lease, and serialize retry-safe observer turns across control processes.

## 2.3.10

Classify packed declaration compatibility through the same emitter on both archive sides, preserving optional nested additions and equivalent private type representations while refusing incompatible patch releases.

Stop graph flows when a target cannot be admitted, preserve the refusal code, and show a durable root's recorded outcome and owner-scoped terminal route. Reuse shared Codex app/plugin isolation for reproducible native execution.

## 2.3.9

A flow graph's stored route check may name a `maps` join or a map item node, as it already could a routes node: the check reads that node's latest delivered output. Before, the join's workers were missing from the settled outputs the check reads, so a check naming the join was always false and the run ended `no-winner` / `no-result-selected` though every node delivered. The run's output stays the terminal nodes' results.

A supervised child's abortable waits (budget, slot, execution) now run through the one `runAbortable` race. Behavior is unchanged: an abort still loses to a result the executor produces in the same tick, and a pre-aborted wait still observes the pending work.

## 2.3.8

A flow graph's stored route check may name any node, not only a terminal one: each condition reads that node's latest delivered output. Before, the check saw only `{ [terminal node]: result }`, so a check that also named an upstream node (for example `fetch-pr /merge_sha` with `review-pr /approved`) was always false, and the run ended `no-winner` / `no-result-selected` though every node delivered. The run's output stays the terminal nodes' results, and the check stays exact.

`AgentGraph.entry`'s documentation now states this contract.

## 2.3.7

Release qualification reads retained ownership from the integration provider's stored environment record and retires obsolete expectations requiring replacement while failed-turn evidence is still pending.

## 2.3.6

A retained run that reuses an environment proves ownership only from the metadata on the provider's own `get` or `create` record. It no longer falls back to a metadata-filtered `list`. With Tangle Sandbox that list filters client-side and walked the caller's whole inventory before admission: about 55 pages and 77 s on a 68.5k-sandbox account, and a 400 past 2,000 sandboxes. An environment record without metadata is now refused at once ("... without metadata, so it cannot prove retained environment ownership").

## 2.3.5

Keep a failed retained invocation's original admissions while its workspace evidence is unverified. Capture retries no longer allocate successor environments; successful accepted turns retain their existing evidence-debt continuation.

Keep complete EOF JSON records visible in live snapshots and activity cadence, without double-counting them when a writer later appends the newline.

Use worker and supervisor reason fields for exact recorded failures while preserving the existing public journal event contract.

Live topology snapshots expose actual event activity time and full-stream median cadence for workers and supervisors, preserve exact recorded child failure reasons, and keep transport heartbeats out of quiet detection.

## 2.3.4

`loadGraphFile` resolves a repeated `needs` entry once, before any host I/O such as an OAuth grant, and collapses a resolved connection that exactly duplicates one already on the profile (authored or resolved). Distinct aliases and capabilities, and conflicting explicit aliases, are kept for the profile schema and the Hub resolver to judge. Before, `needs: [github, github]` or a need equal to an authored connection compiled duplicate references that the shared Hub MCP resolver refused.

## 2.3.3

Publishes the 2.3.2 changes: tag `v2.3.2` failed release qualification on an unformatted test before publication, so 2.3.2 never reached npm.

## 2.3.2

`reconnectRetainedInteractiveRun` and `recoverRetainedInteractiveRun` accept `journalRoot`, and an interactive run's journal is keyed by its session id, so turns sent from a reconnected handle in another process land in the same `observer.jsonl`. A turn record carries its operation id only.

## 2.3.1

A Router call whose completed response could not be observed is never run again, even after the request deadline and even when the caller's transport throws the `SDKError` of a different `@tangle-network/agent-core` copy. Runtime now recognizes the failure by its `context.phase: 'response_observation'`, not by `instanceof`. With discovery-lab pinned to agent-core 1.0.0 beside Runtime's `^1.0.1`, two copies were installed and a completed seat process re-ran up to `retry.maxAttempts` times, one paid model call each.

`agent-runtime-top --web` shows a `router` or `router-tools` worker's conversation: assistant text, tool calls and tool results. These executors run their tool loop in process and stream no progress, so 2.3.0's node streams never covered them ("every worker" overstated it). They retain the conversation as a harness transcript at settlement, and the viewer now renders that transcript when a worker has no stream file, in place of "Native conversation was not captured". `WorkerView` (from `@tangle-network/agent-runtime/tui`) gains optional `transcript: { ref, harness }`, the settled worker's retained-conversation receipt.

## 2.3.0

`startRetainedInteractiveRun({ journalRoot })` now journals the run's lifecycle beside its admissions in `<journalRoot>/<runId>/observer.jsonl`. Each accepted `sendPrompt` becomes an `agent.turn` record carrying its number and operation id, never the prompt. The first `exited` status read, or an accepted `stop`, writes one terminal `agent.run` record: done for a clean exit or a stop, failed for a lost session or a nonzero exit code. `agent-runtime-top --web` then shows the run settle instead of running forever.

A `supervise({ runDir })` run now keeps every worker's progress stream (text, reasoning, tool calls and results, redacted), not only the root's: `<runDir>/streams/<node>.jsonl`, in the `root-stream.jsonl` record shape. A worker that streams nothing writes no file. `agent-runtime-top --web` reads it as that agent's transcript, so a bridge or provider worker's conversation is shown in place of "Native conversation was not captured".

## 2.2.1

`agent-runtime-top --web`: closing the viewer now ends the snapshot stream with `event: end`, so a client can stop instead of reconnecting to a closed server. For a run under a runs root (`<root>/<runId>/observer.jsonl`), an agent's transcript now reads that run's own blobs and projection, so it shows the input the agent was given. When an agent's native conversation was not captured, the transcript also shows the result it delivered (`provenance: 'recorded-result'`).

## 2.2.0

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

`@tangle-network/agent-runtime/durable` exports `durableRunToolSpans(runDir)`: every tool span a finished `supervise({ runDir })` run recorded, read from the directory alone. The root's `root-stream.jsonl` becomes one trace named by the root node id, and each settled node's persisted trace is read from `<runDir>/blobs` and re-keyed to its node id. A node whose trace blob is missing throws `ValidationError`. The continuation panel's trace store reads through the same builder.

A retained admission error whose machine code is not a named platform refusal, and that carries no HTTP status, is no longer settled as a platform `request-rejected` refusal. 2.1.0 matched any such error (for example a dispatch that could not bind to an environment the provider lost), so the run stopped instead of starting a new environment.

## 2.1.0

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

A retained child that settles pending (for example a dispatch the platform refused with HTTP 503) now keeps the provider's machine code on its settled failure and in the result tree, instead of only the synthetic transport cause.

A dispatch the platform refuses before forwarding it (`HUB_CREDENTIAL_REFRESH_FAILED` at HTTP 503) now settles as `request-rejected` owned by `platform`, nothing to reconcile, instead of a lost transport. `RuntimeFailureCause` gains optional `providerStatus` and `retryAfterMs`, read from the provider's typed error beside `providerCode`. Any other 5xx stays `transport`; nothing is retried automatically.

## 2.0.3

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

A wake whose debounce was capped at the deadline warning is now always the deadline wake, even when the timer fires before the wall clock reaches the warning on a loaded host, so the manager is no longer woken a second time at once for the warning.

A manager's wake debounce now ends by its deadline warning, and a wake that falls due at the warning carries both its events and the deadline notice in one turn. Before, a worker that settled within the debounce of the warning pushed the manager's next turn past the deadline, so the run ended without that turn.

`serveTopWeb().close()` now finishes any read in flight and reads once more before ending the event stream, so a run that settles just before the caller closes the viewer still delivers its settled snapshot.

## 2.0.2

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

The `@tangle-network/agent-interface` peer floor rises to `^5.10.2`, so an install whose lock still holds an Interface release without the bounded profile admission (Zod 54404) fails instead of resolving silently.

`agent-runtime-top --web` keeps a supervised run's card when its observer journal carries child turn rows, takes the root's status from its spawn-journal settlement when the observer has none, and shows a run as soon as its spawn journal begins.

## 2.0.1

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

An in-place CLI harness that exits nonzero (including a signal kill on cancel) or times out now reports a failed execution, so its node settles down and a flow is never counted a winner on it.

## 2.0.0

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Fixed flow graphs now admit their model-free Runtime coordinator under a leaf model allowlist. Actual leaf, backend and driver model checks remain enforced.

Deliver ordinary Codex local-harness prompts through its native stdin channel, avoiding operating-system single-argument limits without clipping profile instructions or task content. Preserve leading BOMs, blank-prompt behavior, stderr, cancellation and process-tree cleanup; report incomplete input delivery after reaping the child. Reproducible Codex retains its literal-argv prompt-evidence path because its native debug renderer has no stdin input surface.

`startRetainedRun` and `startRetainedInteractiveRun` accept `journalRoot`; each run appends its admissions to `<journalRoot>/<runId>/observer.jsonl`, and `agent-runtime-top --web --root <journalRoot>` shows every such run as a card.

Preserve supervised environments after dispatch failure and recover through the original keyed intent before requiring a selected backend.

Runtime 2.0 records export-shape changes since 1.0. `RetainedRunStartMaterial` gains optional `preserveEnvironment`; `StartRetainedRunOptions` and `StartRetainedInteractiveRunOptions` gain optional `journalRoot`; `RunLocalHarnessOptions` gains `stdinPromptArgIndex` and `invocation.prompt`; `loadTopSnapshot`'s `runDir` options gain `format: 'workflow' | 'journal'`. Callers need no change. Code that implements, re-declares or exhaustively maps these types must add the new members.

Watch live run roots through agent-runtime-top --web using the shared read-only snapshot model and server-sent deltas.

## 1.0.0

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

In-place CLI teardown joins its harness and profile-input cleanup before acknowledging destruction, reporting a settled failure as permanently unconfirmed without repeated cleanup retries.

Runtime 1.0.0 moves onto the 1.0 leaves. The peers are `@tangle-network/agent-eval` `^1.0.0`, `@tangle-network/sandbox` `^1.0.1` and `@tangle-network/agent-interface` `^5.9.0`; the dependencies are `@tangle-network/agent-core` `^1.0.0`, `@tangle-network/agent-profile-materialize` `^1.0.0` and `@tangle-network/agent-knowledge` `^23.0.0`. Each caret admits every later compatible release, so an app adopts a new leaf minor without a Runtime release. Agent-eval 0.222 and Sandbox 0.69 are no longer admitted: stay on Runtime 0.352 with them. From 1.0.0 a breaking change to a `@stable` symbol is a major release; `@experimental` symbols keep the rules in docs/STABILITY.md. The packed cohort qualifies each peer's floor and the newest published patch of every admitted minor, and a stack adoption leaves the caret peers as written.

## 0.353.2

Qualify SQL ownership recovery against native SQLite write contention and clarify that terminal driver refusals end root runs immediately.

## 0.353.1

Qualify durable parking, cancellation and steering with a recoverable root stop while preserving immediate settlement of terminal driver refusals.

## 0.353.0

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

The local harness launcher reads every reasoning-effort flag from agent-interface `nativeReasoningControl`, so it sends the same flag as the sandbox and cli-bridge. Changes: codex `ultracode` sends `ultra` instead of `xhigh` (reproducible Codex admits `ultra`); claude-code `none`/`minimal` run at `--effort low` instead of being refused; pi `none` sends `--thinking off` instead of being refused; opencode `none` omits `--variant` instead of being refused, and opencode `ultracode` sends the model's ceiling (`max` for GLM, `xhigh` otherwise) instead of `max`. kimi-code 2.x still refuses any effort.

Terminal driver refusals now settle immediately even when root-stop pausing is enabled.

OTLP ids, attribute encoding and partial-success parsing now come from `@tangle-network/agent-trace-contract` 2.2.0 (`toW3CTraceId`, `toW3CSpanId` and its `./otlp` subpath), so Runtime's spans carry the same wire ids and value types as the Sandbox SDK, agent-app and agent-eval. `padTraceId` and `padSpanId` keep their names and are now the contract's `toW3CTraceId` / `toW3CSpanId`, the same rule. `OtelSpan` and `OtelAttribute` are now the contract's `OtlpSpan` and `OtlpKeyValue`, so `kind` and `attributes` are required. Span timestamps keep microseconds.

## 0.352.2

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Preserve fixed-flow entries, gates, hydrated graph metadata and completion-check bindings when compiling a SearchSpec.

Keep workspace erasure checks independent of valid identifiers while retaining checks for leaked content.

## 0.352.1

Admits `@tangle-network/agent-eval` 0.222.x beside 0.221.8 and `@tangle-network/agent-profile-materialize` 0.28.x beside 0.27.x, so apps can take agent-eval 0.222 (zod `^4.6.7`, harness-sessions 0.2) without a second copy.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Require `@tangle-network/sandbox` 0.69.8 or later, the first Sandbox that resolves the stack's agent-interface 5.8 and agent-core 0.13 instead of private 4.0.0 / 0.11.0 copies, and retire the private-copy qualification that exempted those copies from the single-version cohort check.

## 0.352.0

Add `@tangle-network/agent-runtime/chat-turn`: `handleChatTurn`, `deriveExecutionId` and the chat turn types without the `durable` entry's file-backed supervision, campaigns and agent-eval, so a Worker running chat turns does not load them at startup.

Allow loadGraphFile hosts to resolve missing provider needs through an optional asynchronous resolveNeed callback while retaining static binding precedence and canonical graph validation.

## 0.351.0

Bind durable kill-and-resume conformance to the existing clean-root finalization cases after wake-based scheduling changed their turn numbers.

Read explicit durable supervision directories through the existing TUI snapshot API, preserving verified pursuit identity and unknown accounting while keeping workspace reads synchronous.

Preserve validated Bridge subscription remediation across HTTP/SSE, root-driver rejection, durable records and readers; bound malformed failure traversal without replacing the original rejection or caller cancellation/deadline.

## 0.350.2

Keep structured failure evidence identical when a retained child is released normally or healed after a crash.

Qualify the public Sandbox SDK agents and restricted event client release through the guarded packed Runtime consumer and retain the supported peer window.

## 0.350.1

Keep the graph and native-failure process fixtures compatible with release formatting verification.

Qualify the current shared Interface and Core contract bytes while preserving isolated SDK-owned copies and fail-closed resolver checks.

## 0.350.0

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Refresh dependencies, patch vulnerable transitives, and align Eval/Sandbox peer floors with the qualified cohort.

Use native replacement and append controls consistently for local and sealed candidate profiles; preserve coding harness defaults with appendSystemPrompt.

Render inferred graph binding and remote supervisor control result types in the public API documentation without exposing internal validation schemas.

Render the public RuntimeFailureCause type in strict API documentation without exposing its internal validation schema.

Load canonical YAML/JSON graph files or source bytes with literal-safe parameter and trigger bindings, canonical seat effort, injected Bridge seat selection and connection bindings. Persist named route or independent command checks without caller closures, provide a portable graph designer profile, and expose a separately authenticated live control capability. Graph Bridge execution requests and consumes Bridge-owned final JSON while preserving measured usage and the existing durable run records.

Preserve typed worker failure causes through run results, protected remote observation, durable journals and replay; prefer structured upstream diagnostics over generic wrapper codes. Graph seat resolvers receive whether an unavailable candidate is the final preference.

## 0.349.0

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Run seat-bearing native workers in flow graphs through the configured backend while Runtime keeps routing and gates deterministic.

Import canonical trace topology into the graph registry with trace-run links, explicit unknown/running outcomes, and an opt-in observational query policy. Consumers must handle absent completion timestamps and traversal counts on incomplete observations; native writes still require both. Observed designs cannot authorize executable replay.

Reuse verified immutable graph revisions when recording another run, avoiding redundant durable writes while holding the registry lock. Refuse a stored revision whose content no longer matches its address.

## 0.348.1

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Adopt updated Tangle dependency selections and peer ranges across the Runtime and benchmark workspaces.

Preserve completion checks when retained workers resume and persist checked verdicts before accepting new worker results.

Release qualification waits for worker execution before checking durable steering and attach recovery, and verifies process-group cancellation after the descendant is ready.

New unresolved manager provisions retain their original identity until a native stop is confirmed or their own admitted environment is authoritatively lost; loss of an older turn's environment cannot replace a newer create intent. Historical abandoned invocations retain their existing closed replay behavior and require separate reconciliation. Definitive credential refusals before dispatch settle an intent-only nested driver without converting the refusal into retained recovery.

## 0.348.0

Local kimi-code harness runs now materialize a profile's MCP servers: agent-profile-materialize >= 0.27.2 lowers kimi MCP to the `<cwd>/.kimi-code/mcp.json` auto-load surface, so admission accepts MCP-carrying profiles for kimi-code instead of refusing them. The materializer dependency floor rises to 0.27.2 to guarantee the fixed lowering.

Admit root steers at native turn boundaries while a worker delivery waits for durable capture, preserving one delivery per operation and normal cancellation cleanup.

Remove unnecessary registry discovery from pure package assertions, preserve storage fixture failures alongside teardown errors, and validate exact-archive admission through the isolated release qualification workflow.

## 0.347.1

Fix biome lint errors on main (import organization in the private CAS store and its test, unsafe-finally suppression with rationale) that blocked the tagged publish verifier.

The native turn-end control drain no longer applies worker controls first seen after a harness turn ended, and no longer awaits a worker delivery still in flight: a cancel observed only at that boundary expires `not_live` instead of retroactively terminating an already-finished worker, and the run closes without waiting on a blocked event callback. Root-inbox steers are still admitted before the wake-or-pause decision.

## 0.347.0

Keep native turn completion and cancellation responsive while a steer waits for durable event capture. Preserve complete child-process diagnostics during storage recovery checks.

Add complete current-object namespace inventory and reviewed retirement to the existing S3 private CAS store. Consumers fence writers and enforce evidence retention policy; retirement refuses changed inventories and reports remaining objects and payload bytes.

Bind reviewed namespace inventories to the configured S3 endpoint/account as well as bucket and prefix, refusing an inventory from another store even when its object bytes and ETags match.

Qualify the current Sandbox SDK release with the maintained provider and execution package graph.

## 0.346.0

Publish file-journal initialization events atomically so a resumed controller can recover a child interrupted before provider admission with its original identity, input, and deadline. Native managers also admit durable controls at turn boundaries so fast continuations consume accepted steers before entering a pause. Requires the compatible Eval grouped-journal reader from the declared peer minimum.

Add `kimi-code` to the local-harness invocation table: a profile selecting it now runs `kimi -p <prompt> -m <model>` on the worktree and in-place CLI paths, with the shared materializer plan applied as for the other local harnesses. kimi-code 2.x has no reasoning-effort flag, so a requested effort is refused at admission. Profile MCP servers are refused on kimi-code for now: the shared materializer's kimi lowering targets a `--mcp-config-file` flag no published kimi-code accepts (2.2.0/2.3.0 exit 1 on it), while kimi-code 2.x auto-loads `<cwd>/.kimi-code/mcp.json`; the refusal lifts once the materializer lowers to that surface. Harness rows now declare that MCP capability explicitly (`profileMcp`), and admission fails closed for a row without it.

## 0.345.0

Fence run-directory durable writes by acquisition generation and let idle supervised runs park for an existing keeper to resume without holding a process. Update AgentGraph factory-design guidance with task/run identity, service slots and throttled triggers.

## 0.344.1

Patch the MCP SDK and development HTTP, image, documentation, and build dependency chains to remove critical and high advisories while retaining their existing release lines.

## 0.344.0

Waterfall reports and text rendering advance running spans at one observation instant, retain stable settled durations and parent node identities, and return independent snapshots. Pass nowMs to report or render for replay.

## 0.343.4

Admit agent-eval 0.220.x while retaining compatibility with the existing peer floor.

Qualify the clean source cohort before generating versioned release files, so release preparation preserves the cohort verifier's clean-checkout requirement.

release:prepare runs the packed-cohort check before a release is tagged, so a cohort error no longer first appears in Publish.

## 0.343.3

`acquireRunDirectoryLock` and `runDirectoryHolderIsLive` decide whether a `supervise.lock` holder is dead with agent-eval's one dead-owner rule (`@tangle-network/agent-eval/lock-holder`, 0.218.1) instead of a local copy. The lock record keeps `pid`, `startedAt`, `runId` and `processStart` and adds `host`, `bootId`, `pidNamespace` and `lock` (the lock file's inode identity); a holder is reclaimed only when those prove its pid gone, its pid reused, or the host rebooted. A lock written before this release cannot be proved dead and is refused; remove it by hand after confirming its process is gone. The `@tangle-network/agent-eval` peer range is now `>=0.218.1 <0.219.0`.

## 0.343.2

The packed-cohort check installs the Eval versions the registry actually published in Runtime's peer window, so a skipped `.0` release no longer stops a publish.

## 0.343.1

The release cohort names the Eval 0.218.1 and Knowledge 22.0.11 builds that Runtime admits, so the 0.343 release can publish.

## 0.343.0

The agent-eval peer range admits 0.218 (`>=0.216.0 <0.219.0`), whose agent-core `^0.13.1` matches Runtime's, so a packed consumer loads one agent-core.

`subscriptionUsageLimitSignal` reads Claude Code's "You've hit your monthly spend limit" refusal as `subscription-usage-limit`, so a seat chain moves to the next account when one account's extra-usage credits are capped instead of failing the stage. A bare HTTP 429 still is not a plan limit.

`RunReopen`, the type of `supervisePursuit`'s `reopen` option, is exported from `@tangle-network/agent-runtime/durable`, so a caller can name it and the API reference documents it.

A run ends when its check passes or an operator stops it; every other stop can become a wait that alarms. `driverRetry.pauseRootStops: true` (refused with `driverRetry.enabled: false`) makes the root pause where it would stop — `terminal-error`, `no-progress`, `max-attempts`, `repeated-failure`, `pending-unresolved` and `budget-exhausted` — for 5 minutes, doubling to 60, never past a declared deadline; each pause journals one `paused` row with `replacesStop`, `streak` and `resumeAt`, a root steer ends it at once (a budget pause included; a pool still spent pauses again and the steer stays queued), and `continuation.stopPauses` counts them; `createCoordinationTools` also returns `queuedLeadMessages()` and `awaitLeadMessage(signal)`, which the pause uses to wake on a steer. Nested managers and callers that do not opt in keep their stops. For every caller, an `AbortError` that neither the run nor the manager's own stop issued is a lost stream and is retried. `supervisePursuit` gains `reopen: { operator, reason, operationId, budget? }`, which archives a settled `result.json` to `settles/<n>.json`, journals a `reopened` row and resumes the same run id; a resume after a budget-carrying reopen must match that budget. Breaking: `cancelRun` refuses a new request that has no `operator`; a replay of a request written before this release is answered as before, and the `no-winner/cancelled` result now carries the request's `operator`. Measured motive, 2026-10-21 over 259 runs since 10-14: 8 of the 10 driver stops settled runs nobody solved or stopped, 11 of 60 operator cancels named nobody, and Magnetar used 21 run ids for one solve.

`isRecord` and `sha256Hex` come from `@tangle-network/agent-core` instead of private copies. No behaviour change; the `agent-core` range is now `>=0.13.1 <0.14.0`.

## 0.342.2

The packed-consumer gate qualifies an installed Sandbox by its contract copies: a Sandbox inside Runtime's declared peer range whose SDK-private and shared `agent-interface` and `agent-core` copies are the reviewed bytes passes, so a Sandbox patch release no longer blocks a Runtime release. Changed contract bytes, unknown contract versions and Sandboxes outside the peer range still refuse.

## 0.342.1

`subscriptionUsageLimitSignal` recognizes the Z.ai Coding Plan refusal ("Usage limit reached for 5 hour. Your limit will reset at …") as a subscription usage limit, so a seat chain moves past an exhausted GLM plan seat instead of failing the stage (#1986). `docs:freshness` now builds `dist/` first.

## 0.342.0

The packed-package check qualifies Sandbox 0.63.24 and 0.64.0, the versions the `>=0.63.10 <0.65.0` peer window and the 0.64.0 development pin install. Their SDK-private Agent Interface 4.0.0 and Agent Core 0.11.0 copies are byte-identical to the already qualified ones.

A run needs no deadline, and each ending carries its own name. `ContinuationPolicy.deadline`, `SearchSpecInputs.deadline` and `DriverContinuationPolicy.deadlineMs` are optional, and `admitContinuationPolicy` returns `number | undefined`; with neither a continuation deadline nor `budget.deadlineMs`, Runtime arms no root or worker deadline timer, so only the check passing, cancellation, or a spent token, iteration or dollar budget ends the run. Breaking: the lifecycle no-winner union gains `'deadline'`. A run whose `budget.deadlineMs` passed settles `reason: 'deadline'`, and `'budget-exhausted'` now means a spent pool only, so a consumer that matched `'budget-exhausted'` to catch deadline endings matches `'deadline'` as well, and an exhaustive `switch` over the reason needs the new arm. A drive that fails, pauses or is refused after its run was aborted ends the driver loop `'deadline'` when a deadline cut it and `'aborted'` otherwise, never `'terminal-error'` or `'retry-disabled'`. Profile training no longer raises an uncaught `AbortError` when its timeout fires while a file is being opened for hashing. Measured motive, 2026-10-21 over 259 runs: 93 settled on the play's deadline and were labelled `budget-exhausted` with a median 99.8% of their tokens left, and 61 of the 62 `ended: terminal-error` loops were that deadline cutting a turn.

## 0.341.1

No behaviour change: the ephemeral private CAS code and its test take biome's formatting, which held the 0.341.0 publish at lint.

## 0.341.0

Internal restructuring only: no exported name, signature or behaviour changes. The supervisor, scope, driver, worker, environment-provider, private CAS, candidate execution, improvement and coordination-tool factories that ran 300 to 900 lines each are split into named steps and state owners, so no function in `src/` now exceeds 300 lines. Every entry point's export list is unchanged.

`createPrivateCasArtifactPort` takes `ephemeral: true` for a root discarded when its process ends, such as a capture's staging: objects and receipts are written and published without fsync. Never set it on a store read after a restart. Every other store keeps its fsyncs.

## 0.340.0

A barren streak no longer ends a run. Once `continuation.maxBarren` re-entered drives in a row complete without progress, the root driver pauses before each further continuation and re-enters: 5 minutes, then 10, 20, 40, and 60 at most, bounded only by the deadline, the budget and cancellation, and consuming neither `driverRetry.maxAttempts` nor the streak. Each pause journals one `barren-pause` row against the manager (`attempt`, `streak`, `pauseMs`, `resumeAt`, `lastProgressAt`) for an operator alarm, the continued attempt's `DriverAttemptRecord.barrenPauseMs` records it, and the re-entry tells the root that its last turns delivered nothing and to wait on long work of its own inside the turn. Progress, a delivery or a rise in the check's best composite, resets the streak and the pause. `DriverRepromptRefusal` loses `'no-progress'`, so `repromptRefusedBy: 'no-progress'` is never produced; a consumer that matched on it reads `barren-pause` rows instead. Measured motive: magnetar-rust-20261021a settled `no-winner` 14.3 hours into a 48-hour run while its root waited on its own prove.

Runtime removes 518 exports that no repo under tangle-network, no example, test or current doc used (net of the types a public signature still references, which stay exported). They name internal helpers and types; the code behind most of them stays for internal use. If your build breaks on a missing name, import it from a release before 0.339 or open an issue naming the consumer; nothing here changes runtime behaviour. Removed by entry point:

`@tangle-network/agent-runtime`: `AgentKnowledgeReadinessCheckOptions`, `BackendErrorDetail`, `BuildPromptFindingsInput`, `D1DatabaseLike`, `D1StmtLike`, `DELEGATED_LOOP_MODES`, `DelegatedLoopMode`, `DelegatedLoopRegistry`, `DelegatedLoopResult`, `ImproveOptions`, `ImproveResult`, `ImprovementCandidate`, `LoopRunnerCliArgs`, `LoopRunnerCliResult`, `LoopSpanNode`, `McpServeSpec`, `OfficialOptimizerUnavailableError`, `PROMPT_INSTRUCTION_COMPONENT_PREFIX`, `PlannerError`, `RESEARCH_SUPERVISOR_SYSTEM_PROMPT`, `ROLLOUT_POLICY_EXTENSION`, `RawTraceDistillerOptions`, `ResearchLoopResult`, `ResearchLoopRunnerOptions`, `RetainedInteractiveAdmissionError`, `RetainedInteractiveBindingError`, `RetainedRunAdmissionError`, `RetainedRunDispatchBindingError`, `RouterTokenPrice`, `RunDelegatedLoopOptions`, `RuntimeDecisionEvidenceRef`, `RuntimeDecisionKind`, `RuntimeDecisionPoint`, `RuntimeEventOtelOptions`, `RuntimeFailureContext`, `RuntimeRunStateError`, `SqlAdapter`, `SupervisedKnowledgeUpdateInput`, `SupervisedKnowledgeUpdateOptions`, `SupervisedKnowledgeUpdateResult`, `SupervisedKnowledgeUpdater`, `TrainingDatasetDocument`, `VetoedFact`, `WorktreeCheckRunner`, `WorktreeLoopRunnerOptions`, `applyRolloutPolicyToProfile`, `applyRunRecordDefaults`, `buildLoopSpanNodes`, `buildRuntimeEventOtelSpans`, `createAgentKnowledgeReadinessCheck`, `createOpenInferenceFileExporter`, `createSupervisedKnowledgeUpdater`, `d1ToSqlAdapter`, `defaultBuildPrompt`, `defineConversation`, `findingLines`, `formatSupervisedKnowledgeTask`, `generateSpanId`, `isDelegatedLoopMode`, `isSearchEnvironmentFault`, `knowledgeReadinessDeliverable`, `mcpBuildPrompt`, `mcpServeVerifier`, `mcpToolsForRuntimeMcp`, `mcpToolsForRuntimeMcpSubset`, `normalizeRolloutPolicy`, `notifyRuntimeDecisionPoint`, `notifyRuntimeHookEvent`, `parseLoopRunnerArgv`, `parseRolloutPolicy`, `promptInstructionsProfileComponents`, `rawTraceDistiller`, `researchLoopRunner`, `routerTokenPrice`, `runDelegatedLoop`, `runLoopRunnerCli`, `runSupervisedKnowledgeUpdate`, `runtimeFailureCause`, `sanitizeAgentRuntimeEvent`, `sanitizeRuntimeStreamEvent`, `serializeRolloutPolicy`, `settlementFailureCause`, `strategyAuthorMethod`, `structuralRolloutPolicyFromProfile`, `toOtelAttributes`, `toolBuildPrompt`, `worktreeLoopRunner`.

`@tangle-network/agent-runtime/agent`: `AGENT_PROFILE_MATERIALIZATION_AXES`, `AgentProfileMaterializationAxis`, `CanonicalAgentProfileMaterializationAxis`, `KnownAgentProfileMaterializationAxis`, `assertProfileMaterialization`, `collectAgentRun`, `controlProfileMaterialization`, `defineProfileMaterializationContract`, `fullProfileMaterialization`, `profileMaterializationAxes`, `promptControlProfileMaterialization`, `promptModelProfileMaterialization`, `promptOnlyProfileMaterialization`, `promptResourceProfileMaterialization`, `renderProfileMaterializationIssues`, `resolveSubjectPath`, `sandboxActProfileMaterialization`, `validateProfileMaterialization`, `worktreeCliProfileMaterialization`.

`@tangle-network/agent-runtime/analyst-loop`: `AnalystRegistryStreamingLike`.

`@tangle-network/agent-runtime/candidate-execution`: `AGENT_CANDIDATE_EXECUTION_SUPPORT`, `AgentCandidateBenchmarkGraderIdentity`, `AgentCandidateModelGrantActivateInput`, `AgentCandidateModelGrantReservation`, `AgentCandidateModelGrantSettleInput`, `AgentCandidateWorkspaceArchiveLimits`, `CANDIDATE_KNOWLEDGE_RETRIEVAL_CONFIG_ENV`, `CANDIDATE_KNOWLEDGE_ROOT_ENV`, `CANDIDATE_TRACE_ENV`, `CANDIDATE_TRACE_TAGS`, `InMemoryAgentCandidateExecutionClaimStore`, `InMemoryAgentCandidateExecutionClaimStoreOptions`, `PrepareAgentCandidateExecutionOptions`, `RecoverExpiredAgentCandidateOptions`, `candidateExecutionClaim`, `candidateKnowledgeExecutionPaths`, `describeWorkspaceTree`, `omitUndefinedObjectFields`, `parseExactAgentProfile`, `parseExactCandidateProfile`, `persistCandidateOutputArtifact`, `recoverExpiredAgentCandidateExecution`, `scanMaterializedWorkspaceManifest`, `seedWorkspaceTree`, `verifyMaterializedWorkspace`.

`@tangle-network/agent-runtime/durable`: `PursuitNodePlacement`, `ROOT_STREAM_FILE`, `RootStreamReceipt`, `verifyObserverRecords`.

`@tangle-network/agent-runtime/intelligence`: `AgentCandidateExperimentCellExecutionError`, `AgentImprovementActivationReconciliation`, `AgentImprovementActivationResultStore`, `AgentImprovementActivationTransition`, `AgentImprovementMeasuredComparison`, `AgentImprovementProposalSubmissionState`, `AuthoredAgentProfileDiffOptions`, `CandidateProfileMaterialization`, `CapabilitySurface`, `DeliveryBindingKind`, `EffortOverrides`, `ResolvedCapabilitySurface`, `ResolvedHook`, `ResolvedRetrieval`, `ResolvedSubagent`, `SubmitAgentImprovementProposalOptions`, `SubmitAgentImprovementProposalOutcome`, `TraceOutcome`, `buildAgentImprovementActivationTargets`, `createAgentImprovementMeasuredComparison`, `defaultEffortTier`, `normalizeCertifiedProfile`, `resolveIntelligenceBaseUrl`, `resolveRedactor`, `submitAgentImprovementProposal`.

`@tangle-network/agent-runtime/kernel`: `AdmittedFinding`, `AgentEnvironmentProviderRef`, `AgentProfileRef`, `AnalyzeOnSettleRoute`, `AuthorizeDownMessage`, `AuthorizedDownMessage`, `AuthorizedSpawn`, `AuthorizedSpawnContext`, `AwaitWakeInput`, `BranchCapableBox`, `BudgetReconcileFault`, `CONTINUATION_FACTS`, `CheckRead`, `ChildQuestionInbox`, `CodeModeOptions`, `CodeModeResult`, `ContinuationContext`, `ContinuationNoteInput`, `ContinuityMode`, `CoordinationAuthentication`, `CoordinationBinding`, `CoordinationDeliveryEvidence`, `CoordinationHttpAudit`, `CoordinationHttpOptions`, `CoordinationOwnerId`, `CoordinationPublicAddress`, `CoordinationReadAccess`, `CoordinationRejectReason`, `CoordinationStats`, `CoordinationTransportOptions`, `CreateTangleSandboxExactProcessProviderOptions`, `DEADLINE_CHECK_IN_MESSAGE`, `DEFAULT_AUTHORED_PROFILE_SECURITY_POLICY`, `DEFAULT_BUDGET_STOP_HOLD_MS`, `DEFAULT_CHECK_IN_IDLE_MS`, `DEFAULT_DEADLINE_WARNING_MS`, `DeadlineCheckIn`, `DeliverableResolutionInput`, `DownMessageAuthorizationInput`, `DriveHarnessOwnerContext`, `DriverAttemptsExhaustedError`, `DriverBudgetReadout`, `DriverLoopRecord`, `DriverProgressMark`, `EqualKOnCost`, `EscalateQuestion`, `Fanout`, `FlatWidenGate`, `GraphGate`, `InboxReceipt`, `LoopUntil`, `ManagerWake`, `ManagerWakePolicy`, `MapOnSettleRoute`, `PatchDeliverableOptions`, `Pipeline`, `PriorCoordination`, `ProgressSample`, `ProgressTracker`, `ProgressTrackerOptions`, `QuestionEscalationOutcome`, `RenderCorpusToInstructions`, `ReservationWaitRefused`, `ResolveDriveHarness`, `ResolvedSupervisorProfile`, `RetainedPendingCause`, `RuntimeFailureCause`, `RuntimeFailureCode`, `RuntimeFailureContext`, `RuntimeFailureOwner`, `SUBTREE_RESULT_LIMIT`, `SandboxControlClient`, `SandboxEvidenceRetentionError`, `SeatSelection`, `SeatSelectionInput`, `SelectSeat`, `SessionCapableBox`, `SessionTraceBox`, `SharedBoxHandle`, `SharedBoxProcess`, `SpawnPreflight`, `SpawnPreflightContext`, `SpawnRefusal`, `SpawnRefusalCause`, `SqlRunLease`, `SqlRunStoreOptions`, `ToolLoopCompactionOptions`, `TrajectoryReportFn`, `WORKER_TOOL_TRACE_SCHEMA_VERSION`, `WorkerCancelRequest`, `WorkerInteractiveAdmission`, `WorkerSlots`, `WorkerTraceSeamCarrier`, `WorkerWatchOptions`, `admitFinding`, `allOf`, `assertCoordinationBinding`, `assertModelAllowed`, `assertProfileModelsAllowed`, `assertSandboxServedModel`, `builtinShapes`, `canonicalFindingEvent`, `captureBeforeDestroy`, `captureWorkerTraceEvidence`, `checkVerdictOf`, `classifyDriverFailure`, `cliInPlaceExecutor`, `cliWorktreeExecutor`, `collectDelivered`, `createInbox`, `createOpenInferenceFileExporter`, `createProgressTracker`, `createSandboxUsageLedger`, `createShapeRegistry`, `createTangleSandboxExactProcessProvider`, `decodeToolPart`, `describeCodeModeTools`, `distillFindings`, `expandQuestions`, `failedItems`, `finalizeBestDelivered`, `isTerminalDecision`, `legacySupervisorRunsRoot`, `localSandboxClient`, `normalizeAnalyzeOnSettle`, `passedItems`, `patchDelivered`, `pickBestDelivered`, `readWorkerCancelRequests`, `readWorkerTraceContext`, `registerShape`, `resolveSupervisorProfile`, `runCancelRequestFile`, `runCancellationFile`, `runFinalizer`, `runtimeFailureCause`, `sampleFromSettled`, `sandboxEventServedBackend`, `sandboxProgressEvents`, `sandboxSessionTraceSource`, `settlementFailureCause`, `summarizeDriverAttempts`, `supervisorWorkersDir`, `upstreamUnavailableSignal`, `workerCancelRequestsFile`, `workerCancellationFile`, `workerCancellationsDir`, `workerControlLogFile`, `workerInboxFile`, `workerSteerAcknowledgementFile`, `workerSteerAcknowledgementsDir`, `workerSteerRequestFile`, `workerSteerRequestsDir`, `workerSteersDir`, `workerTraceAnalysisStore`, `workerTraceEnv`, `workerTraceHeaders`, `workerTraceSeamKey`.

`@tangle-network/agent-runtime/mcp`: `ANALYST_DEFINITION_BOUNDS`, `AgentMemorySpec`, `AnalystAssignmentRecord`, `AnalystDefinitionIssue`, `AnalystFindingEvent`, `AnalystKind`, `AnalystRunContext`, `AnalystToolGroupName`, `AuthoredAnalystDefinition`, `AuthoredAnalystLimits`, `AuthorizeDownMessage`, `AuthorizedDownMessage`, `CappedDelegationTrace`, `ChildQuestionInbox`, `CodexExecutionDiagnosticError`, `CodexExecutionEvidence`, `CodexExecutionFailureDiagnostic`, `CodexExecutionPolicy`, `CodexTokenUsage`, `ContinuationInstruction`, `CreateHubIntegrationToolServerOptions`, `CreateMemoryToolServerOptions`, `CreateWorktreeOptions`, `DEFAULT_LOCAL_HARNESS`, `DELEGATE_DESCRIPTION`, `DELEGATE_FEEDBACK_DESCRIPTION`, `DELEGATE_FEEDBACK_INPUT_SCHEMA`, `DELEGATE_FEEDBACK_TOOL_NAME`, `DELEGATE_INPUT_SCHEMA`, `DELEGATE_TOOL_NAME`, `DELEGATE_UI_AUDIT_DESCRIPTION`, `DELEGATE_UI_AUDIT_INPUT_SCHEMA`, `DELEGATE_UI_AUDIT_TOOL_NAME`, `DELEGATION_HISTORY_DESCRIPTION`, `DELEGATION_HISTORY_INPUT_SCHEMA`, `DELEGATION_HISTORY_TOOL_NAME`, `DELEGATION_STATUS_DESCRIPTION`, `DELEGATION_STATUS_INPUT_SCHEMA`, `DELEGATION_STATUS_TOOL_NAME`, `DELEGATION_TRACE_MAX_BYTES`, `DELEGATION_TRACE_MAX_SPANS`, `DefinedAnalystRecord`, `DelegateArgs`, `DelegateCodeResult`, `DelegateFeedbackArgs`, `DelegateFeedbackHandlerOptions`, `DelegateFeedbackResult`, `DelegateResearchResult`, `DelegateUiAuditHandlerOptions`, `DelegateUiAuditResult`, `DelegationHistoryHandlerOptions`, `DelegationHistoryResult`, `DelegationProfile`, `DelegationStateCorruptError`, `DelegationStatusArgs`, `DelegationStatusHandlerOptions`, `DelegationTraceCaps`, `DelegationTraceCollector`, `DetachedSessionRefParts`, `DetachedTurnResumeDriverOptions`, `DiffOptions`, `DiffResult`, `DownMessageAuthorizationInput`, `DownMessageDeliveryAttempt`, `DownMessageDeliveryOutcome`, `DownMessageEvent`, `DriveTurnCapableBox`, `DriveTurnTick`, `EscalateQuestion`, `EventAcknowledgement`, `GitRunner`, `GraphSubtaskPreparation`, `GraphSubtasks`, `HUB_DATA_PROVIDER_KINDS`, `HubIntegrationClient`, `HubIntegrationToolsOptions`, `InMemoryDelegationStore`, `InMemoryFeedbackStore`, `InProcessExecutorDescribePlacement`, `LeadMessage`, `LocalHarnessResult`, `MEMORY_FILE_ENV`, `MEMORY_ITEMS_ENV`, `MEMORY_LOG_ENV`, `MEMORY_NAME_ENV`, `ManagerReentryState`, `MemoryItem`, `PeerAuditAccess`, `QuestionDecision`, `QuestionEscalationOutcome`, `QuestionEscalationRecord`, `QuestionEscalationTarget`, `QuestionPolicy`, `QuestionRecord`, `RemoveWorktreeOptions`, `ResearchSource`, `ResolvedMemoryEnv`, `SPAWN_RESOURCE_PATH_MAX_BYTES`, `SUPPORTED_PROTOCOL_VERSIONS`, `SettleDetachedCoderTurnOptions`, `SettledWorker`, `SourcedHarness`, `ToolOutcomeEvent`, `WorkerWatchOptions`, `WorktreeHandle`, `analystToolGroupNames`, `buildDelegationTraceSpans`, `capDelegationTrace`, `captureWorktreeDiff`, `coderTaskFromArgs`, `createDelegateFeedbackHandler`, `createDelegateUiAuditHandler`, `createDelegationHistoryHandler`, `createDelegationStatusHandler`, `createDelegationTraceCollector`, `createDetachedTurnResumeDriver`, `createHubIntegrationToolServer`, `createInProcessTransport`, `createMemoryToolServer`, `createWorktree`, `delegationProfiles`, `detachedTurnEvents`, `downMessageRefusalReasons`, `eventToSnapshot`, `formatDetachedSessionRef`, `harnessNativeTools`, `harnessSupportsReasoningEffort`, `hashIdempotencyInput`, `hostDirectoryReader`, `hubIntegrationTools`, `localHarnessExecutable`, `mcpToolsForRuntimeMcp`, `mcpToolsForRuntimeMcpSubset`, `mergeTraceEnv`, `parseAuthoredAnalystDefinition`, `parseCodexTokenUsage`, `parseDetachedSessionRef`, `parseMemoryItems`, `questionEscalationTargets`, `readMemoryItemsFile`, `removeWorktree`, `resolveMemoryFromEnv`, `settleDetachedCoderTurn`, `sourcedHarnesses`, `traceContextToEnv`, `validateDelegateArgs`, `validateDelegateFeedbackArgs`, `validateDelegateUiAuditArgs`, `validateDelegationHistoryArgs`, `validateDelegationStatusArgs`.

`@tangle-network/agent-runtime/placement`: `LoopProfileRefusalOptions`, `SandboxOnlyRequirementsOptions`, `authoredPlacement`, `loopProfileRefusal`, `resumedPlacement`, `sandboxOnlyRequirements`.

`@tangle-network/agent-runtime/profiles`: `CoderTask`, `MultiHarnessResearcherFanoutOptions`, `UI_FINDING_SEVERITIES`, `UI_LENSES`, `coderTaskToPrompt`, `createResearcherValidator`, `multiHarnessResearcherFanout`.

`@tangle-network/agent-runtime/tui`: `ProvisionSupervisorConnection`, `ProvisionSupervisorRequest`, `ProvisionedSupervisor`, `RenderOptions`, `RenderTarget`, `RenderedTopFrame`, `SupervisorBase`, `SupervisorCleanupReceipt`, `TopAppOptions`, `renderTopFrame`, `renderTopFrameWithLayout`, `renderTopOnce`, `runTopApp`.

`@tangle-network/agent-runtime/workspace-store`: `HARNESS_MEMORY_BEGIN`, `HARNESS_MEMORY_END`, `HarnessNativeFiles`, `SEALED_CONTENT_PREFIX`, `WorkspaceCodecError`, `WorkspacePolicyError`, `aesGcmContentCodecFromEnv`, `captureHarnessMemory`, `checkOperationId`, `createAesGcmContentCodec`, `harnessActor`, `ingestHarnessMemories`, `isSameWorkspaceWrite`, `memberIdFromPath`, `memoryDivergence`, `normalizeMemoryText`, `openWorkspaceBytes`, `parseHarnessActor`, `projectHarnessMemory`, `rankEntries`, `renderHarnessMemory`, `sealWorkspaceBytes`, `withContentCodec`.

## 0.339.0

A flow graph's multi-member join no longer depends on the order its members settle: the target's task is `{ from: { nodes }, evidence }`, with the edge's member nodes in declared order and every member's latest settle in `evidence`, so a resume that replays members in another order re-admits the same key instead of failing with a journal key conflict (#1962). A single-source edge keeps its task shape, so journals written before this change still replay. A routes edge that spawns a node which already has a settled worker in the flow (a back edge, such as a capped repair loop) passes `successorOf` that worker, so a repair attempt's journal row and lineage name the attempt it succeeds (#1963).

About 710 names that no known consumer imports are removed from the public entry barrels, and `api-surface.json` is re-recorded (#1965). The code behind them still runs inside Runtime; only the exports are gone. Every type a public signature references stays exported (#1968), so the API docs build with no warnings. A consumer that imported one of them must import a supported entry point instead or ask for the name back.

## 0.338.0

A supervisor no longer exits when an accepted root turn's workspace capture fails (an expired Platform key, a Sandbox error page, a capture timeout). The failure is journaled once per source as an `evidence-pending` row (`EvidencePendingEvent`: `environmentId`, `executionId`, `error`, `since`), the source environment is preserved and never mutated, the next turn starts in a new environment, and the run settles as it would. While the supervisor lives, the owner retries the capture with the backoff `EVIDENCE_RETRY_BACKOFF_MS` names, and the release tries once more: a capture that lands pays the debt and releases the source, and a source still owed is kept, named in `teardownUnconfirmed[].kept` with `keptFor: 'evidence'`. An unfinished input an older coordinator admitted into such a source, but never dispatched there, is journaled `execution-abandoned` (`outcome: 'uncertain'`) and replaced by a new invocation elsewhere. Before, each restart met the same failure: 66 supervisor starts in 17 runs, 76.7 wall-hours with nothing driving the run. A retained turn whose credential command (`Tangle credential command failed (exit N)`) fails before any dispatch is now a pause, never a pending invocation: its `driver-attempt` record has `classification: 'unavailable'`, `unavailableSignal: 'credential-unavailable'`, the command's `exitCode` and `resumeAt`, and it never counts toward `pending-unresolved`. Before, 306 such attempts stopped 10 nodes and lost 7 runs.

The `static-fanout-synthesize`, `isolated-writers-integrate` and `per-item-pipeline` examples are flow graphs. The first two start their parallel roles as entries and join them into one synthesis or integration node, with no root brain; `per-item-pipeline` runs find, verify and publish as a nested flow graph per item through a `maps` edge. The examples catalog fingerprints a maps item's nested graph as its own topology.

Flow graphs fork and join. A `routes` edge whose `to` lists several nodes spawns them all in one traversal (each under key `route:<edge>#<traversal>:<node>`); one whose `from` lists several nodes is a join that fires once every member has settled, with each member's latest result in the target's evidence. A route into a node that still runs throws `GraphRouteError` with the new `reason` `'target-live'` (`'unrouted'` otherwise). `GraphTopology` gains `entry`, so a maps edge's `graph` item and a `run_graph` subtask may be flow graphs: inside a maps item each `{ item: true }` entry task becomes the item, and a down settle fails that item only, leaving the join to `onItemFailure`. The `dependency-waves` example is now a flow graph with no driver brain.

Flow graphs stop at human gates. `AgentGraph.gates` (also on `GraphTopology`) declares `{ id, question, choices }` vertices that are not agents: a `routes` edge into a gate awaits the new `RunGraphOptions.decideGate({ gate, visit, question, choices, evidence })`, and one edge per choice leaves it with `when: { pointer: '/choice', equals: <choice> }`. `{ kind: 'choose', choice, by }` routes on that edge, and a `finish` leaving the gate outputs `{ [gate]: { choice, by } }`; `{ kind: 'stop', reason, by }` ends the run with no winner `'stopped'` and `GraphResult.stopped.edge` `gate:<id>`. Each decision is one `routes` ledger row `gate:<id>` with `EdgeTraversal.gate: { by, choice | stop }` and its journal twin; a decision the run journal already holds is replayed instead of asking again. The wait counts against the run's deadline. `decideGate` is required when a graph declares gates, and gates are refused inside a maps item's graph or a `run_graph` subtask. New exported types: `GateRequest`, `GateDecision`, `GraphGate`.

A killed flow graph resumes from its run directory and runs no finished step twice. The route walker replays the flow from its spawn journal. A step whose done settlement is on disk comes back committed (`resumed: 'completed'`), and its result takes the live settle path at once: routes, maps and gates. An in-doubt step is re-admitted once under `<key>#2`, and a second in-doubt ends the run with `GraphResult.stopped.reason` `in-doubt:<node>`. A journaled gate decision is replayed without calling `decideGate`. Map item and join spawns are now keyed `map:<edge id>#<expansion>:<index>` and `map:<edge id>#<expansion>:join`, where expansion is the source node's 1-based done-settle count. This applies to every graph with a `maps` edge, root-driven graphs included: their journal spawn rows and assignment ids (`key:map:…`) carry these keys instead of `ordinal:<n>`. A map whose source settled before a kill now re-expands after the restart, runs only the items with no done settlement, and runs its join once. A journal written before this change holds unkeyed map rows, so a flow resumed from it runs those map items again.

Flow graphs fix three review findings. `runGraph` now refuses a flow graph in which any routes cycle crosses no edge with `maxTraversals`: one capped edge no longer bounds a whole strongly connected component, so a capped `a -> b` beside an uncapped `b <-> c` loop is refused before compute, and the `ValidationError` names the uncapped cycle's nodes (`b, c`). A stored graph keeps the flow graph's `entry` and `gates`: `recordGraphRun` stores and hashes them, `graphFromStored` restores them, and `run_graph` by `graphDigest` runs a stored flow graph exactly as it runs the inline form. Digests of graphs without `entry` are unchanged; a flow graph's digest now covers its entry. A killed flow graph restarted after its entry settled continues along the entry's outgoing route; that path shipped with flow-graph resume, and a three-node kill-and-restart conformance case now holds it directly. The flow conformance case killed after its map source settled no longer fails when the reference run executes the map items out of order.

`runGraph` runs fixed pipelines, conditional branches, bounded repair loops and stop rules from graph data. Set `AgentGraph.entry` and add `routes` edges (`{ kind: 'routes', from, to: node | { stop } | { finish }, directive, when?, evidence?, maxTraversals?, continuity? }`): Runtime spawns the entries and fires the first matching route on each usable settle, with no model root and no caller brain. A `stop` edge returns no winner `'stopped'` with `GraphResult.stopped`; a settle no edge matches throws `GraphRouteError`. The `role-chain`, `conditional-skip`, `proof-gate` and `loop-until-dry` examples are flow graphs.

## 0.337.2

`runAgentRounds` iterations keep one snapshot per streamed text or reasoning part, as `openSandboxRun` turns do since 0.336.1. Each iteration had held every opencode `message.part.updated` frame, each carrying the part's whole text so far, for the whole run: O(L²) bytes per long turn, which still crashed the platform API (heap 423 MB to 2 GB in 18 min) after the `openSandboxRun` fix.

Runtime admits `@tangle-network/sandbox` 0.63.10 (`>=0.63.10 <0.63.11`) beside the existing windows and develops against it. Sandbox 0.63 lets `CreateSandboxOptions.secrets` carry host-scoped `SecretBinding` objects; `providerAsSandboxClient` without `mapCreateOptions` passes secret names and refuses a binding, which a neutral environment input cannot express.

## 0.337.1

The private CAS runs its fsyncs on up to 16 threads of their own instead of libuv's four-thread pool, a tree capture stores 64 files at a time instead of 16, and a full offload pass lists 16 shards at a time (https://github.com/tangle-network/agent-runtime/pull/1913). On drew-gtr-pro's busy USB archive disk, a 9,448-file workspace capture stored 6.5 objects/s against 1.3 objects/s before. Every fsync, hash check and durable receipt is unchanged.

## 0.337.0

`captureAgentCandidateWorkspaceToArtifacts` and `captureAgentCandidateWorkspaceTreeToArtifacts` take `excludedPaths`: root-relative files or directories left out of the capture, each by its exact path, such as a provider's retained native session tree (`__retention__/sessions/<id>`) that the native capture already keeps, or a rebuildable virtualenv (`.venv`). On Discovery canary 20b these were most of each 25 to 27 MB workspace capture; the agent's own files were under 0.2 MB.

## 0.336.1

`@tangle-network/agent-runtime/runtime` exports `ReenteredWorkers`, the type of `ResumedWork.reentered`.

A sandbox turn no longer holds every streamed frame of a text or reasoning part. opencode sends one `message.part.updated` per token, each carrying the part's whole text so far, so a long single turn held O(L²) bytes, and concurrent audit workflows took the platform API to an out-of-memory crash. `openSandboxRun` now keeps the newest snapshot of each part at its newest position and drops that frame's `delta`, which already sits in its text. Delta-only frames and all other events are kept as they arrived, and `collectAgentResponseText` and `collectAgentFinalMessageText` return the same text as from the full stream.

## 0.336.0

The `agent-runtime-mcp` `delegate` supervisor is told that only a worker's result is delivered and that it must spawn at least one worker; router brains answered small intents themselves, which settled `no-children-spawned` with the answer discarded. `MCP_SUPERVISOR_INSTRUCTIONS` appends the caller's policy for the workers the supervisor authors, such as the only harness and model its worker boxes can run.

## 0.335.0

`@tangle-network/agent-runtime/runtime` exports `HeldForContinuation`, `HeldRelease` and `DEFAULT_BUDGET_STOP_HOLD_MS`, which the budget-stop hold (`Executor.heldForContinuation`, `environment-teardown.heldRelease`, `budgetStopHoldMs`) already referenced.

`createInPlaceCliExecutor` takes `env`: variables set or removed for that executor's harness process only (a seat rotation's `CODEX_HOME` or `CLAUDE_CODE_OAUTH_TOKEN`), never written to `process.env` or a receipt. The in-place leaf now runs Codex with `--dangerously-bypass-approvals-and-sandbox`, as it runs Claude Code with `--dangerously-skip-permissions`, because Codex's `workspace-write` sandbox keeps `.git` read-only and has no network, so a caller could not commit or push its own tree; the worktree leaf keeps its sandbox. `subscriptionUsageLimitSignal` is exported from the kernel entry, so callers rotating subscription seats use the same usage-limit rule as the driver.

A keyed provider worker whose turn ends over its budget now keeps its environment: it still settles `done` with its result and `budgetViolation`, and `spawn_worker` with the same key and a `budget` starts a new worker that continues the same environment and harness session where it stopped (`resumed: "continued"`, `priorWorkerId`; the journal's `spawned` record carries `successorOf` and `continues: { ofWorker, environmentId }`). Without a `budget` the key still returns its committed result. The held environment is released by `cancel_worker` on the stopped worker, at the scope's join barrier, or after `budgetStopHoldMs` (supervise option, default 600,000 ms; `0` keeps none), whichever comes first; each release journals an `environment-teardown` with `heldRelease: 'cancel-worker' | 'scope-join' | 'hold-ceiling'`. A settled keyed worker with a `budgetStop` also carries `budgetStopNext`, which says how to continue or release it.

`agent-runtime-mcp` builds its Sandbox client from `TANGLE_SANDBOX_API_KEY` when it is set, and from `TANGLE_API_KEY` otherwise. A platform key serves one product, so a caller holding a Router key and a separate Sandbox key now passes the Sandbox key under its own name, while `MCP_SUPERVISOR_ROUTER_KEY` stays the supervisor's router key. Neither key is forwarded into a worker box.

## 0.334.0

A worker turn that completes past its budget keeps its committed result. The drive ends at the turn boundary instead of throwing `supervisor budget exhausted`. The node settles with that result and a `budgetViolation` naming each channel with the amount reserved and the amount spent, and the manager's settled event carries `budgetStop` (`tokens 235,857 of 42,000`). A `done` settle that carries `budgetViolation` is budget-stopped work, not finished work, and readers must show it that way: roster lines read `done (budget stop: ...)`. `BudgetOverspend.channel` gains `deadline` (time given and time taken, in ms) for a child that settled past its time box. The pre-turn refusal names the spent channels too. Before, the Lab's limits audit counted 28 such worker turns (26.77 turn-hours) metered and then thrown away.

A capture port may return `stages` beside its snapshot: its own split of the capture time, in its names and units (for example `exportMs`, `archiveStoreMs`, `offloadMs`, `exportBytes`). Runtime copies it verbatim onto the `workspace-capture` journal event, keeping up to 16 finite, non-negative numbers.

A turn's end no longer waits for native session copies before its workspace capture. The periodic copy in flight is cut short, as the live workspace copy already is, and the final session copy runs beside the workspace capture instead of before it. On canary test-acceptance-canary-20261019o (0.332.2), these copies put the capture start 59-66 s after the turn's result.

A driver whose attempts end in the same Sandbox `PartialFailureError` twice in a row with no progress stops with `repeated-failure` and the typed error as the cause, instead of re-entering the same half-provisioned box for the fifteen-minute outage window. Discovery run queens21-h22-capture-root-1-20261019c re-entered four such boxes 154 times in 37 minutes on `mkdir: cannot create directory '/work': Read-only file system`.

A private CAS offload pass after a process's first reads only the objects that process wrote without a durable receipt, instead of listing every object of the store and reading its receipt. The first pass of each process is still full, so objects an earlier process left without a receipt are uploaded, and a pass is full again whenever the host must evict over its local budget. On canary test-acceptance-canary-20261019q two full passes per capture took 60.1-63.2 s on each native copy.

A profile the box cannot be provisioned for no longer burns boxes. On a provider backend, `spawn_worker` asks the provider's `validateProfile` before any box exists, and refuses the spawn with the new `SpawnRefusalCause` `unprovisionable-profile`, naming each error's code and path, so the manager fixes the profile. A Sandbox provisioning refusal that still reaches a box (HTTP 422 with code `PROFILE_FILE_MOUNT_OUTSIDE_ROOTS` or `PROFILE_FILES_MATERIALIZE_FAILED`) settles the spawn as terminal and reads as refused-before-it-ran. Before, both were retried as a lost transport: queens21-h22-capture-root-1-20261019c retried a mount on a read-only root filesystem 154 times across 4 workers.

The Sandbox peer range admits `0.62.14` (`>=0.61.1 <0.61.2 || >=0.62.2 <0.62.3 || >=0.62.14 <0.62.15`), qualified against agent-interface 5.7.0 with the same nested contracts as 0.62.2. 0.62.14 carries the SDK side of native-copy content omission (agent-container #11969), which agent-provider-tangle 4.4.5 needs for its faster native session copies.

The Sandbox peer range admits `0.62.15` (`>=0.61.1 <0.61.2 || >=0.62.2 <0.62.3 || >=0.62.14 <0.62.16`), qualified against agent-interface 5.7.0 with the same nested contracts as 0.62.14. 0.62.15 carries agent-container #11974, the SDK errors for profile files: `PROFILE_FILE_MOUNT_OUTSIDE_ROOTS` and `PROFILE_FILES_MATERIALIZE_FAILED` at 422, which Runtime treats as terminal provisioning refusals, and `PROFILE_FILES_MATERIALIZE_INTERRUPTED` at 502.

## 0.333.1

A quota refusal whose stated reset is more than 6 hours away is probed once an hour, instead of on the doubling pause that capped near 5 minutes. A reset within 6 hours is still held exactly.

## 0.333.0

A driver whose attempts fail instantly (under 30 s) with the same error, 10 or more in a row over at least 5 minutes, stops with the new `DriverAttemptStop` `repeated-failure`, even while the rest of the run spends or settles. Before, the run-wide progress mark read each such failure as progress, and the barren bound never fired: magnetar-rust-20261017c retried `connect ECONNREFUSED 127.0.0.1:32897` 1,258 times.

## 0.332.3

`modelSilenceMs` runs only on a bridge route that declares `toolCallSpans: true` in `GET /v1/capabilities?model=`, meaning its stream reports each tool call at start and end. A turn on any other route is refused before dispatch. cli-bridge's opencode backend reports a tool call only once it has finished, so the bound would cut a long tool.

## 0.332.2

A retained owner cuts short its checkpoint rotation's captures when a turn hands over its end-of-turn work, before that turn's final session copy, and starts no rotation until that work is done. Before, the rotation yielded only when the workspace capture itself started, after the session copy.

## 0.332.1

The workspace catalog resolves `@tangle-network/sandbox` to 0.62.2 only. With the union range the lockfile kept agent-bench on 0.61.1 beside Runtime's 0.62.2, so the packed-consumer check saw two Sandbox copies and failed `verify-runtime-bench` (`Property '#private' ... refers to a different member`), which blocked the 0.331.2 and 0.332.0 publishes. Runtime's own peer range still admits 0.61.1 and 0.62.2.

## 0.332.0

A bridge backend can set `modelSilenceMs`: a turn whose model sends nothing for that long, while no tool call is open, fails, its bridge run is cancelled, and the driver re-enters the run. A tool call the bridge reported and has not answered holds the clock, so a long tool is never cut. Off when absent.

## 0.331.2

The sandbox peer admits `@tangle-network/sandbox` 0.62.2 (`>=0.62.2 <0.62.3`) beside 0.61.1, qualified against agent-interface 5.7.0. 0.62.2 sends a trace id on `exec` and runs `exec` directly from a Worker; its dependencies and peers match 0.61.1.

## 0.331.1

A bridge turn that runs out its own `timeoutMs` deadline is a failed turn, and the driver re-enters the run, counted and bounded like any other failure. Before, it surfaced as an `AbortError`, which classified terminal and settled the run.

## 0.331.0

A turn's final workspace capture no longer waits behind checkpoint captures on the same evidence store. Private CAS `offload()` callers that arrive while a pass waits to start share that pass, and each stops waiting at its own signal; before, every put could queue a full pass of its own (Discovery canary test-acceptance-canary-20261019j spent 26.6 minutes storing one 31.7 MB archive). A turn's workspace capture starting cuts short the captures of a checkpoint rotation, which also have their own 2-minute bound (`WORKSPACE_CHECKPOINT_ROTATION_CAPTURES_MS`); a checkpoint cut short is kept and captured at release. The journal gains `workspace-checkpoint-fork-ready` and `workspace-capture-started`.

## 0.330.0

A nested manager's `ask_parent` now reaches the manager that spawned it when the product installs no `escalateQuestion`: the question joins the parent's questions under that worker's id, wakes the parent, and the parent's `answer_question` delivers the answer back down. Before, every nested manager answered `no-parent`; magnetar-rust-20261017c dropped 8 escalations, including "URGENT cross-crate build break on main", with "this manager has no parent inbox". A product `escalateQuestion` still takes precedence, and the root keeps `no-parent` when nothing is above it.

`ChildQuestionInbox`, the type of `CoordinationToolsOptions.onChildQuestionInbox`, is exported from the `mcp` and `runtime` entry points.

`RouterTransportConfig` (and the `router` / `router-tools` executor backends) take an optional `routing: { only?, allowFallbacks?, requireModel? }`. Runtime lowers it into every Router request as `providerOptions.gateway.{only, allowFallbacks}` and `require_model`, merged with any profile `extraBody.providerOptions`. Braid's Z.ai-only release proof (all-costs #10337) sent no routing and was served by fireworks/glm-5p3; it now passes `{ only: ['zai'], allowFallbacks: false, requireModel: true }`.

## 0.329.0

A manager whose bridge turn ends before the bridge acknowledges it now records `executor-failed-before-receipt`, and its `execution-bound` binding names the session Runtime started (`execution: { kind: 'session', id }`), instead of `root-agent-did-not-report` with no session. The unknown arm of `ExecutionBindingReceipt` gains an optional `execution`. magnetar-rust-20261018b:s2 ran 177 model calls in its bridge session and no record named it.

A manager's heartbeat wake no longer costs a model turn while every live worker is still making progress: Runtime re-arms the heartbeat and keeps waiting, and the next wake reports `quietHeartbeats`. A stalled worker (idle past `stallAfterMs`), no live worker, an event or the deadline still wakes the manager. magnetar-rust-20261018b spent 58 of its root's 79 turns, about 37% of root spend, on 15-minute heartbeats that changed nothing.

A spawn whose authorization runs the child on another harness, provider or model than its parent authored is no longer silent. The `spawned` journal record, `Handle`, `NodeSnapshot` and the settled worker carry `modelSubstitution: { requested, ran }`, and `spawn_worker`, `observe_agent` and the settlement a manager reads add a `modelWarning` naming the route that ran. magnetar-rust-20261017c's root reported a cross-family claude-opus referee that authorization had run on GLM-5.3.

## 0.328.0

An `AgentGraph` can fan out over a list that exists only at run time. A `maps` edge (`{ kind: 'maps', from, pointer, to | graph, join, directive, maxItems, concurrency, onItemFailure, itemBudget? }`) runs one item per element of the array its JSON pointer selects in `from`'s settled result, through the same admission, pinning and conserved pool a spawn takes, then hands the `join` node `{ results, failures }` in item order. The driver spends no model turn on items or the join. `concurrency` throttles items and never refuses one; a list over `maxItems`, a pointer that does not select an array, or a concurrency above the run's worker slots is refused with a ledger row and wakes the driver. `onItemFailure: 'all-or-refuse'` stops starting items after a failure and refuses the join with the failures listed; `'settled-subset'` joins the delivered results with the failures beside them. An item may be a nested graph, started through the `run_graph` path. The edge ledger and its journal twin carry one expansion row, one row per item (with `map.index`) and one join row; `EdgeDeliveryOutcome` and the journal `edge` event add `failed` for an item or join that ran and did not deliver. Coordination gains the `map` event, `SuperviseOptions.mapOnSettle` (graph-owned in `runGraph`) and `WorkerSpawnContext.map`.

## 0.327.0

A manager re-entered after a turn that did not finish now receives every event that turn was given, in full, instead of only its sequence number and type: `ManagerReentryState.unacknowledged[].event` carries the event as its wake showed it. magnetar-rust-20261017c's 09:59Z and 20:41Z operator steers were delivered to turns that usage limits ended, and the re-entry named them only as `#N lead-message`, so neither reached a prompt.

The sandbox peer moves to `@tangle-network/sandbox` 0.61.1 (`>=0.61.1 <0.61.2`), qualified against agent-interface 5.7.0. It is the first Sandbox whose `onTiming` declaration type-checks for strict consumers (`exactOptionalPropertyTypes`); its dependencies and peers match 0.60.92, and it adds the `./public-templates` export.

A `spawn_worker` call without a `label` now labels the worker with its profile name, and only an unnamed profile falls back to `worker`. magnetar-rust-20261018b's 13 workers were all labelled `worker`, so no tree or run view showed a role.

## 0.326.1

Running native-session copies are paced to the retention port's capture slots: each mirror waits at least its last copy's duration times the port's running mirrors divided by `maxConcurrentCaptures`, and a session that received no provider event since its stored copy is not copied again. queens21-h22-swarm16-20261018b copied 9 sessions every 2 minutes through 4 slots at a median 134 s, which kept every slot busy and dropped copies past the 30-minute bound.

## 0.326.0

The sandbox peer moves to `@tangle-network/sandbox` 0.60.92 (`>=0.60.92 <0.60.93`), with its owned-file fingerprint qualified against agent-interface 5.7.0. `@tangle-network/agent-provider-tangle` 4.4.1, which cuts a native capture from 1.50 GB to 39 MB, requires sandbox 0.60.88 or newer; 0.60.86 could not install beside it.

A driver refusal that names its quota reset (the Z.ai Coding Plan's opencode `Usage limit reached for 5 hour. Your limit will reset at …`, read as +08:00) holds the node until that reset, never past the run's deadline, instead of probing every 15 s to 300 s, and records `resumeAt` on the paused attempt. magnetar-rust-20261018b spent 219 of 324 driver attempts probing that window (#1849). Consumers reading `DriverAttemptRecord` see a new optional `resumeAt` on an `unavailable` attempt.

## 0.325.16

A run cancelled before it is re-entered settles `no-winner` / `cancelled` from its journal, with no executor recovery, turn or environment, and its cancellation reads `cancelled`. A resumed run whose request was acknowledged only as `cancel_requested` by a process that died is aborted again. Before, such a resume threw on the aborted recovery, and the next one re-ran its work to budget exhaustion (queens21-h22-tree4-20261018a). Settling such a run releases no environment it left open; the consumer's retire path releases them.

## 0.325.15

A resumed retained root recovers its accepted workspace with a source lookup bounded by the retention port's `timeoutMs`, not a fixed 30 s, and a lookup that times out says so with its bound. A box idle about 21 minutes took over 30 s to answer; the capture stayed pending and the resumed supervisor exited (test-acceptance-canary-20261018h).

## 0.325.14

A managed child that no `resolveDeliverable` gave a check of its own settles on its own accepted `submit_result`, as a graph node does. It was held to the run's check, so its submission was refused until the run's own check passed: the child never settled and its waiting manager was only ever woken by the 15-minute heartbeat (test-retained-root-wake-20261018b).

## 0.325.13

A retained run's drain registers one reaction on the exact result for the whole drain, not one per event read, so each drained event is released after its read. Per-read reactions on the run-long promise kept every drained event reachable: free-tier Discovery supervisors reached 1962 MB of heap at 61 minutes and aborted at the 4 GB limit.

## 0.325.12

A `run_graph` lead that runs on a harness starts and settles on its own submission. Since 0.325.3 the node check it holds needed a continuation policy, so every such graph was refused before its lead started.

## 0.325.11

An exact result wakes a retained turn at once again on a quiet stream: 0.325.4 through 0.325.9 held a stream that owed its terminal frame open for up to five seconds after its exact result. A stream now reads on after its exact result only while its frames keep arriving, each within 100 ms of the last, so a burst sent with the result is read whole and a quiet or frameless stream closes on the result at once.

## 0.325.10

Admit Sandbox 0.60.86, whose replay reader rejoins a connection that stays silent for three heartbeats, so an exact result read no longer hangs on a dead stream.

## 0.325.9

A private CAS pass to a buffered-only durable store (no `putStream`) copies one object at a time, as before 16-at-a-time offload, because a buffered copy holds the whole object in memory.

A private CAS `offload()` pass copies host-only objects 16 at a time. One at a time, each object cost a store round trip plus a receipt with two fsyncs: 2 objects/s on a USB drive, so one archived run of 3,563 objects held a Discovery retire pass for 30 minutes.

## 0.325.8

A workspace tree capture stores its files 16 at a time and each distinct file once. Every file's put waits for its own durable copy, so capturing one file at a time cost a store round trip per file (one 2 KB file per 1.8 s in Discovery retire salvage on drew-gtr-pro).

A private CAS pass or put that waits for another caller's copy in flight stops at its own abort signal, so one stalled upload no longer holds every pass in the process.

A durable copy that moves no bytes for `durableStallMs` (a new `PrivateCasOptions` field, default 2 min) is abandoned and retried, so a store that hangs without failing no longer holds every put and pass waiting on that digest (#1830).

## 0.325.7

A private CAS put or `offload()` that finds its object already being copied to the durable store waits for that copy instead of reporting it pending, so two captures sharing one store no longer refuse each other with "durable offload is pending after capture" (a regression in 0.325.6).

## 0.325.6

A private CAS put uploads its own object instead of sweeping the whole store, so capturing into a host that keeps its objects is linear rather than quadratic; an explicit `offload()` still runs the full pass.

## 0.325.5

0.325.4 was tagged but not published: two retained-provider tests still expected a stream that owes its terminal frame to settle within 500 ms, while 0.325.4 keeps it open for its tail until the observation bound. 0.325.5 carries every 0.325.4 change with those tests matched to that behavior.

## 0.325.4

`supervise` refuses, when the run starts, a caller's `perWorker` that no child can ever be admitted under. With `reservationPolicy.ownerShare`, each `perWorker` channel must fit the pool less the owner's kept share; without one, a token or iteration ceiling equal to the whole pool is refused because the first child would leave the owner no next turn. The `ValidationError` names the channel and the reservable amount, so a misconfigured run fails in seconds instead of starving its children hours in (#1815).

A retained provider stream that its exact result outran keeps reading for its tail: up to five seconds after its last frame, then once more from its replay position. A root's retained stream now records the turn's last tool calls and text instead of ending early with `eventStreamComplete: false`.

## 0.325.3

A managed node of a `run_graph` subtask settles on its own `submit_result`: the run's completion check and continuation no longer hold graph nodes, so a graph under a check that only its caller's result can pass settles and wakes its caller with `{ deliverable, edges }`.

## 0.325.2

Complete the candidate secret-reference boundary release with source formatting accepted by the publisher lint gate.

Refuse profile secret fields that the current Sandbox SDK cannot carry before direct Sandbox execution as well as candidate conversion, and limit the peer range to the qualified Sandbox artifact.

## 0.325.1

Accept the current Agent Interface, Eval, and Sandbox cohort and verify the Tangle Provider through the packed consumer.

## 0.325.0

A bridge profile whose provider shares its harness's name keeps the provider on the wire: `harness: opencode` with `provider: opencode` (opencode's keyless free tier, such as `glm-5.3-flash-free`) now sends `opencode/opencode/<model>`, so opencode receives `opencode/<model>` instead of the bare model it could not resolve.

Run agent graphs durably and as subtasks. `superviseGraphPursuit(graph, { pursuitId, runDir, ... })` on `/durable` owns a run directory for a `runGraph` run the way `supervisePursuit` owns one for `supervise()`: `supervise.lock` for the call, `observer.jsonl`, `result.json` at settle (the graph's supervised result), `failure.json` on a throw, refusal of a settled directory, and resume from the spawn journal in a new process. A new coordination verb, `run_graph`, lets a manager whose profile grants `agent_runtime_coordination_run_graph` start an `AgentGraph` (as data, or a stored graph by `graphDigest` from `SuperviseOptions.graphRegistry`) as ONE subtask: the graph's root node runs as a nested manager inside one reservation from the caller's conserved pool, every node runs its pinned profile plus its edge directive, and the subtask settles with `{ deliverable, edges }`. Its edge events land in the run journal with `graph` naming the graph's root node. `spawn_worker` refuses a profile carrying `metadata.agentRuntimeGraph`, which only `run_graph` writes, and the provider-visible profile drops it.

## 0.324.0

A registry analyst lens that throws, or whose trace cannot be read, now publishes `{ analystRunFailed }` like a failed agent analyst instead of escaping the settlement drain; later lenses and agent routes on that settlement still run. `AnalystRegistry.run` receives an optional `AnalystRunContext` whose `charge(spend)` meters lens spend into the run's conserved pool as Runtime-owned accounting, and `analystsFromRegistry` charges each eval analyst run's measured usage, failed runs included. Token counts the transport derived are charged as unknown, and under a dollar ceiling a lens with unknown dollar cost keeps its findings and closes dollar admission, as an agent analyst's unknown cost does.

Final and `backend_error` stream events, and coordination `settled` events for down workers, carry `failure: { code, owner, cause, providerCode? }`: a stable code and owner read from the failure's structure, and redacted, bounded cause text. A turn whose own deadline expired reports `deadline-exceeded`, not a cancellation, and a failure the Sandbox reported without throwing is classified from its `errorCode` and `statusCode`. `runtimeFailureCause(error, { signal, deadlineExpired })` and `settlementFailureCause(down)` classify a thrown failure or a down settlement the same way. Existing `reason`, `error` and `message` fields are unchanged.

A retained execution that settles `terminal-event-lost` now names why its event stream stopped short in the settlement reason, instead of leaving that text only inside an AggregateError's members.

Continue retained turns when a verified workspace capture lacks only raw process I/O. Record the coverage gap and preserve the source for evidence; workspace, identity and archive gaps still block continuation. A checkpointed seat switch holds a partial-capture source instead of retiring it.

Share committed JSONL writes and file locking across Runtime-owned stores. Graph and profile run registries now serialize atomic keyed updates and preserve prior records on corrupt input or failed publication. Keep replacement order and bounded snapshot storage unchanged.

Stop retaining a second full-history message index in router transcript capture; turn events retain only their pending messages while the evidence archive preserves the complete conversation and physical provider receipts.

Run one-shot fixture generation and verification directly through Node's supported tsx loader, removing the unnecessary CLI supervisor and IPC socket.

## 0.323.0

Peer mail now uses one message shape. Remove `kind` from `send_mail` calls and use optional `replyTo` for threading and optional `evidenceRefs` for supporting material. Removed the published `PeerMailKind` type, `kind` fields from `PeerMailSendInput` and `PeerMailEnvelope`, and the `evidence-required` refusal. Delivery guards and coordination audit events remain in place.

Allow supervised peer roots to read one another's journals and recorded agent events with `peerAudit: true`, through the existing `read_journal` and `observe_agent` tools. Peer steering and writes retain their existing ownership boundary. `traceTools: false` removes both observation tools from the root and all authored descendants. `superviseFleetCapabilities` exposes support before a consumer builds an opted-in run, and node tool context carries the stable peer root owner for product-owned page permissions. The parent peer-mail capability now reaches recursive managers through the existing Runtime attachment, so managed peer roots can discover and message each other without changing their canonical profiles.

## 0.322.4

Republish with regenerated release artifacts (0.322.3 shipped stale testing fixtures). Carries the retained-turn capture fix: failed turns with incomplete workspace capture stay under the driver retry policy.

## 0.322.3

Republish of 0.322.2: the 0.322.2 tag failed release lint before publishing. Includes the retained-turn capture fix (failed turns with incomplete workspace capture stay under the driver retry policy).

## 0.322.2

Keep failed retained turns under the driver retry policy when workspace capture remains incomplete. Journal pending evidence and preserve its source while retrying in another environment; accepted turns still require complete capture before reuse.

## 0.322.1

Retire an obsolete package-helper unit fixture that assumes every supported Sandbox peer ceiling ends at a minor boundary. Keep the actual packed, standalone, cohort, Edge and native provider qualification paths unchanged.

## 0.322.0

Limit peer maxima to the checked standalone cohort so fresh installs cannot silently select unqualified artifacts. The exact release cohort and current Lab and Braid pins remain admitted.

Stop retrying typed credential route refusals before admission, while preserving reconciliation uncertainty after execution may have occurred.

Translate provider-backed session creation into neutral fields instead of sending an unsupported raw Sandbox request. Refuse unmapped physical controls unless the caller supplies the existing mapping callback. Steerable provider creates retain the worker attempt as their stable create key. The adapter preserves the exact subscription profile on streaming, one-shot, dispatched and session turns. Fresh subscription calls without an explicit turn key receive one operation identity before provider dispatch; exact replays retain their existing coordinates.

Expose remote supervisor tree and bounded live worker events through a separate read capability on the existing coordination listener. Provider workers can receive their own peer-mail MCP attachment, subject to provider capability checks, without receiving manager authority.

## 0.321.0

Keep completion from skipping an inbox-accepted lead message while its publication is pending, preserving independent-turn delivery and the existing deadline exception.

Avoid retaining prompt-only provider events and account provider prompt usage through the shared receipt ledger, deduplicating cumulative and replayed receipts while preserving observed optional counters and reported cost. Add SandboxUsageLedger.settledUsage() to read a detached snapshot of the latest settled turn.

`continuation.session: 'fresh'` starts a new harness session on every re-entry, in the same environment with its files, whose input is the full re-entry task. `compileSearchSpec(spec, inputs)` compiles a seven-axis `SearchSpec` (or one of `searchPresets`: solo, tree, swarm, peers, sla) onto exactly one `supervise` or `runGraph` call and records `searchSpecDigest` on the run's root.

Require Eval 0.214, which adds the ledger-core Merkle exports Runtime uses for trace roots. The Eval peer range moves to `>=0.214.0 <0.215.0`.

Commit every archived turn to a trace root. The journal record that cites an output with an event array (`execution-result`, `execution-evidence`, and the `settled`, `cancelled` or `reconciled` record of a non-retained child) now carries `traceRoot: { root, ref, leafCount }`. Each turn's events get one root: an `execution-evidence` record whose events the node's result already rooted, as a retained owner's deferred workspace capture stores them, carries none. The `TraceRootArtifact` stored under `ref` holds one salted leaf per archived event and a final summary leaf with the event count and the tool calls by name, so one event or one count can be proven with a Merkle inclusion proof against `root`. Records written before this release carry no `traceRoot` and still replay. `TRACE_ROOT_SCHEMA`, `TRACE_SUMMARY_SCHEMA`, `TraceRootArtifact`, `TraceSummary` and `TraceRootReceipt` are exported from `/kernel`.

`mapSandboxToolEvent` now projects codex tool items (`raw` events carrying `item.started` or `item.completed` for a command, MCP, collaboration, web search or file change item) as one `tool_call` per item id and one `tool_result` when the item completes. Codex turns previously projected no tool calls, so `SandboxLeafOut.toolCalls` and streamed tool events now include them.

The candidate profile conversions (`freezeGenericAgentCandidateProfile`, `assertCandidateProfileBinding`, `agentCandidateProfileAsAgentProfile` and `assertCandidateProfileExecutionSupport`) now refuse Interface 5.3 profile `proxySecrets` and secret-ref config values in MCP and hook `args` or `env` with a `ValidationError` that names the field, instead of dropping them. The refusal is temporary: Sandbox still ships its own Interface 4.0.0, which cannot carry these fields, and the refusal lifts once Sandbox adopts Interface 5.3. The packed release gate qualifies Sandbox 0.60.58 with Interface 5.2.1 and 5.3.1; Sandbox's own contract copies are byte-identical to 0.60.53's.

## 0.320.1

Qualify the Sandbox 0.60.53 packed cohort. Its published files differ from 0.60.51 only in bundler chunk names and a development dependency, with no type or code changes; the release guard still rejects changed or unknown Sandbox contract artifacts.

## 0.320.0

A retained manager woken while its previous turn's workspace capture was still running now receives what settled during that capture, and no longer lists a finished worker as running. `DriveHarness` reentry gains optional `refresh(): Promise<void>`: a custom harness should await it after any wait for the previous turn's workspace capture and before `compose`, or its woken turns keep the wake composed before that wait.

## 0.319.10

Publish the retained workspace recovery repair with a packed consumer qualified against Sandbox 0.60.51. The release guard continues to reject changed or unknown Sandbox contract artifacts.

## 0.319.9

Recover a completed retained turn’s missing workspace evidence before its environment can run another turn. Preserve prompt result journaling and accepted spend; a failed root capture remains re-enterable without repeating inference or destroying its source.

## 0.319.8

Retained provider turns now deliver committed results before their final native session copy. The retained owner completes that copy before workspace capture and before reusing or releasing the environment, so slow evidence export no longer delays a completed child turn from reaching its caller.

## 0.319.7

Journal completed retained turns before their workspace capture so slow evidence export cannot hide a child result or root turn from its caller.

## 0.319.6

Require Interface 5.2.1 and reuse its canonical profile differ instead of maintaining a second complete-profile field/resource algorithm. Preserve Runtime provenance, stored activation changes, and the final exact candidate digest guard while restoring explicit empty resource siblings and immutable knowledge generations.

Require knowledge-axis support when a compound resource change is validated against an execution materialization contract. Retain the existing knowledge/resource regressions and qualify the published Interface 5.2.1 release cohort.

Reconcile retained exact results from quiet subscriptions before the first event and after terminal frames. Preserve ready binding, replay, refusal, and usage evidence within a finite observation-work budget, retain the original invocation if that budget is exhausted, and keep partial usage totals unknown without blocking on subscription cleanup.

## 0.319.5

Preserve buffered retained provider events and accepted turn completion when an exact result becomes available, while still settling a completed turn whose event subscription stays open.

## 0.319.4

Retained provider turns now reconcile as soon as their exact execution result completes, even when the event stream stays open. This wakes the calling agent for completed child turns and queued work while recording incomplete stream observation.

## 0.319.3

Fixed packed Runtime release verification on CI runners without a configured Git identity.

## 0.319.2

Declare compatible first-party dependency ranges in the published Runtime package so consumers can share their existing Core, Knowledge, and Profile Materialize installations.

## 0.319.1

Publish the retained-turn recovery fix after correcting release verification for temporary Git fixtures and independently delivered wake events.

## 0.319.0

Align the executable release cohort with Runtime's Interface 5, Eval 0.213 and Knowledge 22 requirements, and lock the published Materialize 0.25.2 artifact. Qualify the exact Sandbox 0.60.49 SDK-owned contract boundary alongside the retained 0.60.41 tuple without relaxing artifact checks or changing the Sandbox development pin.

Refuse unresolved profile knowledge declarations before generic/candidate conversion, profile binding and candidate execution admission instead of silently dropping them. Empty declarations and best-effort requests also fail closed; separately captured candidate-bundle knowledge remains supported.

Compose router-tools profile code-mode settings with host-owned restored state and policy. Profile opt-in retains the host store and direct-only tools, and explicit execution limits use the tighter host/profile value. Profiles can select ordinary tool presentation with codeMode: false; tool grants, normal handler authorization, Runtime budgets and metering are unchanged.

`graphDesignerExtraTools`: the meta-graph designer's three tools (`designer_lookup_graph`, `designer_run_graph`, `designer_history`) on the existing `extraTools`/`executeExtraTool` seam. A supervisor root whose only tools are these becomes a designer agent: it looks up what a task shape has run, replays the stored winner (near-zero inference) or authors a new graph as data, and every run is recorded with terminal accounting — running IS recording. Execution stays environment-owned: the caller closes over how graphs run and how the deliverable's check is re-bound.

`graph-registry`: the designer's memory — graphs and their outcomes as files in a workspace. One JSONL record per run (graph digest, task-shape digest, outcome, terminal cost, ledger shape), the exact graph content-addressed beside it; the deliverable's check stays environment-owned. `lookupGraph` returns replay (the delivered-and-cheapest graph for the task shape — near-zero inference on a rerun over the same sandbox) or author, with the reason stated. Ships with `skills/graph-designer`: an agent whose job is designing graphs, recording every run, replaying winners, and mutating losers one axis at a time.

Prepare the Interface 5 portable-transfer provider cohort; publication and strict packed-consumer qualification are required before release. Accepted transfers require the exact request and receipt; retained start attaches through the provider's authoritative lookup and dispatches the receipt's run coordinates without allocating a replacement. Recovery binds the profile, complete workspace snapshot and accepted receipt, and never destroys the imported destination on failure. Ordinary retained starts remain unchanged. Export the existing pure `assertProfileMaterializes` helper for clients whose provider has no optional profile-validation method.

The packed-package check installs CLI Bridge, Tangle, Daytona and E2B adapters with strict peers and exercises receipt-authorized attachment and first dispatch through the public CLI Bridge adapter. This fixture makes no cloud allocations or model calls. Tangle and other adapters remain unavailable for attachment until their deployed capabilities qualify it; package checks do not replace live Braid evidence.

Align the unreleased Runtime transfer implementation with Interface 5, Core 0.12, Eval 0.213, Knowledge 22, and the matching provider adapters. Require the selected-content transfer wire contract; Interface 4 transfer records are not rewritten or silently resumed. Keep original records intact and explicitly reconstruct and review a new Interface 5 transfer request before retrying. Published Runtime 0.318 remains on the Interface 3 cohort; consumers must opt into this new minor release and qualify their receiver before enabling transfer attachment.

`profile-registry`: named AgentProfiles with run receipts — the bottom layer of the designer's memory. Profiles content-addressed by the interface's canonical digest, revisions write-once, one JSONL record per run; `bestProfileFor(name)` answers "which prompt revision is winning?" by the graph registry's documented heuristic (delivered beats failed, then cheaper, then recent). A record must match the revision that ran, and a tampered revision file is refused — so "did the v2 prompt improve?" is answered by receipts, not argument.

Bound retained provider event observation and exact-result reads so a missing terminal event cannot leave a supervised root or worker running silently. Settle from the original exact result when available; otherwise record an attributable pending state without replaying the execution. Deduplicate replayed provider events by identity before metering.

Preserve provider-specific tool-call fields, including Gemini thought signatures, through buffered and streamed Router responses and both Runtime tool loops. Each parallel call keeps its own fields when replayed with its result; Runtime retains authority over the call ID and function. Opaque streamed extension values replace earlier values only at their top-level key.

Capture and restore tracked, dirty, deleted, staged, and unignored untracked repository files with `repositoryContents: 'working-tree'`. Bound and verify the complete staged index before restoration, preserve user Git exclusions, and leave concurrent destination files intact when restoration fails.

`./workspace-store`: `withContentCodec(store, codec)` seals every entry's `content` at rest, on any adapter. Paths and index fields stay plaintext, and the tenant and path are bound into the ciphertext. `createAesGcmContentCodec` (AES-256-GCM, a key id inside each value so keys rotate) and `aesGcmContentCodecFromEnv` (`WORKSPACE_STORE_KEYS`, `WORKSPACE_STORE_KEY_ID`) ship the codec, and `sealWorkspaceBytes` and `openWorkspaceBytes` cover R2 bytes. With an `operationId`, a replayed put seals to the same bytes, so `operationId` replay holds under encryption.

`./workspace-store`: put and delete take an optional `operationId`. A store that sets `idempotentOperations` returns the applied entry or tombstone when an at-least-once caller repeats an operation, instead of a conflict; `workspaceStoreContractCases(make, { idempotentOperations: true })` checks it. The in-memory store honours it.

Add reference-only workspace capture and restoration through the existing canonical archive and artifact owners. Capture persists and verifies artifacts before returning references. Restore authorizes streaming reads, verifies canonical manifest and archive bytes, enforces bounds, and refuses pre-existing destinations before materialization. Cancellation is checked through staging and before publication, with cleanup confined to owned staging. SDK owners retain source provenance and accepted workspace identity; providers retain allocation ownership and readiness. This local composition does not qualify a deployed provider restore or claim atomic directory no-replace.

## 0.318.0

A release's checkpoint captures share one 15-minute bound (`RELEASE_CHECKPOINT_CAPTURES_MS`): a capture it cuts short keeps its checkpoint and source, as a failed capture does, and the run settles instead of waiting on each capture's own port bound in turn. Live workspace captures stop whenever a turn ends, the copy in flight included, even for a turn closed by its consumer (a deadline or budget stop) in an environment kept for recovery; before, those kept capturing until the process exited, on the capture slots the release shares, and kept a settled supervisor's process alive. The release's checkpoint handle lookups share the same bound.

A graph node can be a code node: `AgentProfile.model.metadata.codeMode` (true, or `{ concurrency, maxCalls, timeoutMs, memoryLimitBytes, directTools }`) presents `tool_search` + `codemode` instead of the raw tool set for that node's workers on the router-tools backend — one authored program over the granted handlers instead of one tool call per turn. The profile declaration overrides the backend default per node; validation is fail-loud and host-owned options (wasm/workerUrl/store) are refused. Rebuilds the worker-level half of #998 on the current AgentGraph contract.

A turn that reaches its deadline can continue instead of failing. `streamToolLoop`'s `capped` yield for `deadline` now carries `messages`: the conversation after the system prompt, with every tool call answered. Passing them back as `priorMessages`, with `userMessage` omitted (now optional), continues the same turn in a later process.

Replace the unused supervisor-only code-mode interpreter with general Runtime script execution using the standalone pi-codemode QuickJS/WASM engine (not the Pi harness). `runCodeMode` and `createCodeModeTools` are available from `/kernel`; `router-tools` executors, the existing brain loop, and local MCP clients can use the same code-mode presentation. Nested calls retain the original authorized handler and receive cancellation and parent call identity. Structured values, native image output and explicit conversation store snapshots are preserved. The old `codeModeSupervisorTools`, `CodeModeRunner`, and `unsafeInProcessRunner` exports are removed; consumers should use the general toolset or execution option. Node 22.19 or newer is required. Program heaps are not crash checkpoints, and external effects are never automatically replayed. Tool-name normalization collisions and overflowing finite timeouts are refused before execution. Exceeding the total-call cap revokes the program even when guest code catches tool errors.

## 0.317.0

`ToolLoopCall` carries optional `providerFields`, which the tool loop echoes onto the call's assistant `tool_calls` entry in the next request. A Gemini 3 model returns `extra_content.google.thought_signature` on each tool call and refuses the follow-up request with HTTP 400 when it is missing.

## 0.316.0

New `@tangle-network/agent-runtime/workspace-store` subpath: a Worker-safe versioned workspace store port with compare-and-set revisions and erasure tombstones, an in-memory adapter, `memory.*` and `files.*` tools bound to a trusted turn with a default `MemoryPolicy` and `admit` hook, `renderPinnedMemory`, and `runWorkspaceStoreContract` / `workspaceStoreContractCases` for persistent adapters.

## 0.315.1

Clears the lint errors that stopped the 0.315.0 publish. No API change; 0.315.0 never reached npm, so this is the first release with `./placement` and tool progress.

## 0.315.0

A coordination credential without `ttlMs` now lives as long as its scope, not its scope's deadline. A child's own time box checks the child in and keeps it running, so a checked-in child can still record its state and submit; every stop (cancellation, the run's deadline, its lead stopping it) still refuses the credential at once. Every coordination refusal now carries a JSON-RPC error body naming its reason (`credential-refused`, `scope-stopped`, `request-limit`, `action-timeout` and the rest), and the audit event records it as `reason`.

New edge-safe subpath `@tangle-network/agent-runtime/placement`: `placeExecution()` chooses the cheapest tier (`inference`, `loop`, `sandbox`) a unit of work's declared requirements and resolved profile allow, never reading the prompt, and returns a `PlacementRecord` (`chosen`, `policy: 'agent-placement/3'`, `reason`, `coveredAxes`, `rejected`). It is Platform's `agent-placement/2` moved here with identical decisions and reasons (the tier `worker` is named `loop`), plus two opt-ins: `vacuousAxes: ['permissions']` covers a deny-only permissions map, and `inlineSkills` covers profile skills on `loop`. A pinned harness always runs in the sandbox. `resumedPlacement`, `authoredPlacement` and `sandboxOnlyRequirements` keep a retry on the tier it began with. In `/tool-loop`, `executeToolCall(call, { progress })` lets a running tool report progress: `streamToolLoop` yields each update as `{ kind: 'tool_progress', toolName, toolCallId, update }` in order before that call's `tool_result`, and `runToolLoop` passes it to `onToolProgress`. Executors that take only the call are unchanged.

The profile-authoring skill now opens with what makes a spawned profile start: the native tool ids each harness accepts (from agent-dev-container's materializer), the exact `agent_runtime_coordination_` key prefix, an explicit `model.metadata.credentialSource`, and the inheritance rule that leaves a child without coordination keys unable to write Knowledge pages; then the four things every assignment names. It stays under the 16,384-byte inline bound.

## 0.314.2

Runtime admits `@tangle-network/agent-eval` `>=0.209.1 <0.212.0` and develops against 0.211.3, so Eval 0.211's `gpt-6-luna` price reaches Runtime consumers, with `@tangle-network/agent-knowledge` `^20.0.1`. The packed cohort runs Eval 0.209.1, 0.210.0 and 0.211.3. Eval 0.211.3 depends on harness-sessions by range; 0.210.0 through 0.211.2 pinned it exactly.

## 0.314.1

A retained dispatch that Sandbox did not admit stops the driver after one attempt, as a refusal before admission (`pendingCause: 'request-rejected'`, classification `terminal`). Sandbox reports this with `dispatched: false` and another execution id, and agent-provider-tangle 3.6.11 throws it as `TangleDispatchNotAdmittedError` (`code: 'DISPATCH_NOT_ADMITTED'`). Before, it was named "requires reconciliation before replacement" and retried until `pending-unresolved`.

## 0.314.0

Checkpoint cleanup reserves workspace capture capacity before creating its temporary Sandbox fork, so a fork cannot suspend while waiting in the capture queue. A cancelled owner leaves the queue promptly, and a fork that resolves after the capture deadline is still torn down.

The root driver stops with `stop: 'pending-unresolved'` (and the record's `pendingCause`) once `maxConsecutiveFailures` abandonments have each been replaced by an invocation that failed reconciliation the same way, instead of retrying the next one through the whole transient-outage window and settling an untyped `no-progress`. `DriverAttemptStop` gains `'pending-unresolved'`; consumers that switch over it exhaustively add the case.

## 0.313.3

`AgentProfile.model.metadata.stream: true` now streams tool-free direct Router turns too, so a long thinking-model answer is no longer cut off by the Router's request deadline; the streamed turn returns the same content, reasoning, finish reason, usage, billed cost, and served-model checks as the buffered one, and a caller abort now stops a streamed completion mid-body.

## 0.313.2

Served-model identity checks treat provider slugs that differ only by hyphens (`z-ai` and `zai`, `x-ai` and `xai`) as one provider, so a Router route that reports OpenRouter's `z-ai/glm-5.3` satisfies a profile declaring `zai/glm-5.3`. Every other provider substitution is still refused.

## 0.313.1

Releases 0.313.0, which failed its publish verify: the persona estimate test priced gpt-4o-mini, which the Router catalog (#1663) does not list; it now uses gpt-6-luna.

## 0.313.0

Tokens no provider billed are priced from the Router catalog (`routerTokenPrice`, `priceTokens`, `ROUTER_PRICE_SOURCE`, regenerated by `scripts/sync-router-prices.mjs`), with cache reads at the cached rate, so a subscription run on a model agent-eval's table lacks (gpt-6.1-sol) records API-equivalent dollars instead of `usdKnown: false` (#1663).

A root resumed on another segment (`supervise({ segment })` with another model, effort or harness) now drives on it: its materialization stays attributed to the registered root profile, the segment is materialized once after its `root-segment` record (a `seat-materialized` record), and a resume reads the root's latest materialization. Before, every drive of such a root on the Tangle provider was refused "scope owner materialization changed mid-run" until its retry bound.

## 0.312.0

A run settles only on a terminal condition: the deadline, a cancel, an exhausted budget, a result the check accepts, or the no-progress bound. `report_blocked` whose probe fails no longer closes the run: the reply says so, `continuation.blocked` records both errors, and the root is re-entered like any turn that ended unmet (`continuation.closedBy` loses `'blocked'`). `supervise({ segment })` replaces `modelChange`: a resume may move the root to another model, provider, reasoning effort or harness, and record the caller's `stack`, as a new segment of the same run id; the journal's `root-segment` record (replacing `model-changed`) names what the root runs on from then and why, and a fresh run records its first segment. A harness change starts a new native session from the latest workspace checkpoint. `RootModel`/`RootModelChange` become `RootSegment`/`RootSegmentEntry`.

## 0.311.2

Allow Agent Profile Materializer 0.22 alongside 0.21. Qualify the maintained profile admission and candidate execution paths against 0.22 so consumers can adopt its declared MCP permission fixes without overriding Runtime dependency bounds.

The profile-authoring skill now states a node's role as the first entry of `prompt.instructions`, which every harness reads while keeping its own system prompt. It notes that Codex and Gemini refuse `prompt.appendSystemPrompt` at materialization, and that `prompt.systemPrompt` replaces the whole harness prompt (17,730 characters of base instructions on Codex).

The profile-authoring skill fits inline in a spawned profile again (16,310 of 16,384 bytes) after the role-channel guidance grew it; 0.311.1 failed its publish verify on this size check.

## 0.311.1

The profile-authoring skill fits inline in a spawned profile again (16,357 of 16,384 bytes): duplicate submit_result, served-tool and reference lines are removed and the deadline check-in guidance is shortened. 0.311.0 failed its publish verify on this size check.

## 0.311.0

A resumed run can move its root to another model: `supervise({ ..., modelChange: { model, reasoningEffort?, reason } })` keeps the run id, recorded identity, coordination owner and settled children, and executes the recorded root profile with `model.default` (and `model.reasoningEffort`, when given) replaced. The spawn journal records one `model-changed` event, with the time and reason, whenever the model differs from the one the run last ran. Any other profile change still refuses as a resume identity mismatch, and a fresh run refuses `modelChange`.

## 0.310.0

A child's own time box (`budget.deadlineMs` on a spawn) is now a check-in, not a kill: at the deadline a steerable child is told to record its state and submit what it has, and keeps running while it makes progress; it is stopped only after 30 minutes without progress, by its budgets, by cancellation, or by the run's own deadline. `deadlineCheckIn: { idleMs }` sets the idle bound; `deadlineCheckIn: false` restores the stop at the time box. A child without an inbox is stopped at its time box as before.

## 0.309.0

Remove the unimplemented `pause`, `resume`, and `ask` variants from `RootSignal`. Older callers now receive a validation error instead of silent success. Root cancellation and inbox steering keep their existing behavior.

## 0.308.0

A supervised manager no longer ends its run on a turn left pending. A capacity refusal before dispatch, such as agent-provider-tangle's `TangleCredentialCapacityError` when no subscription account has room, is now refused before it ran and pauses the driver; it used to be named "requires reconciliation before replacement" and retried until the barren bound settled the run `driver-failed`, as Discovery run terraform-dc-tokens-20261006d did after 20 identical refusals. A turn the provider answered but cannot resolve, twice the same way or once when it would end the run, is abandoned: Runtime stops it at the provider, journals the new `execution-abandoned` kind with the outcome it confirmed (`stopped` or `uncertain`), and the driver continues in a new invocation, while the journal refuses any later admission or result of the abandoned turn. `DriverRetryRun.resolvePending` is the hook, and `DriverAttemptRecord.abandoned` marks the attempt. Time paused for capacity no longer counts toward `driverRetry.transientOutageMs`.

## 0.307.2

Reissue the 0.307 release with retained owner checkpoint recovery and periodic workspace capture after the prior publish tags stopped before npm.

## 0.307.1

Align release verification with agent-interface 3.1.1 and its profile seat axis so the 0.307 recovery changes can publish.

## 0.307.0

Capture and verify a running provider workspace on its own interval, so a failed final capture does not erase all workspace evidence from a long turn.

Restore retained owners from their latest workspace checkpoint when a provider reports the prior environment failed or expired, while preserving separate evidence of source cleanup.

## 0.306.2

`verifyAgentCandidateWorkspaceTree` reads a tree's manifest as a stream when the store offers one. A private CAS whose durable store has evicted the local copy serves it as a stream, and its buffered read may refuse, so a checkpoint capture on such a store was refused and its checkpoint kept.

## 0.306.1

Runtime resolves `@tangle-network/agent-profile-materialize` 0.21, the release whose peer is `@tangle-network/agent-interface` ^3. 0.20.x peers on ^2, so `pnpm peers check` failed in the publish workflow and 0.304.0 through 0.306.0 never reached npm.

## 0.306.0

A retained owner's workspace checkpoint is now deleted only after its files are captured into the run's content-addressed store. Runtime forks the checkpoint into an environment that runs no harness, passes it to the new optional `ProviderWorkspaceRetentionPort.captureCheckpoint`, verifies the returned tree (every file in the store, and the checkpoint's marker bytes), journals `workspace-checkpoint-capture` with the tree digest, and destroys the fork; `workspace-checkpoint-cleanup` names that digest in `capturedDigest`. Without `captureCheckpoint`, or when a capture fails, the checkpoint is kept and the cleanup receipt says why in `refused`. New journal kinds: `workspace-checkpoint-fork-requested`, `workspace-checkpoint-capture` and `workspace-checkpoint-fork-teardown`. `captureAgentCandidateWorkspaceTreeToArtifacts` and `verifyAgentCandidateWorkspaceTree` store and verify a workspace as one object per file content plus its manifest, and the artifact ports gain an optional `locate({ sha256, byteLength })`, which `createPrivateCasArtifactPort` implements. Measured on Discovery Lab run terraform-dc-tokens-20261006d, 76 of the first 101 checkpoint deletions had removed the only copy of a director's workspace.

## 0.305.0

Removed the legacy CRIU fork probe: `probeSandboxCapabilities`, `SandboxCapabilities`, `CriuCapableClient`, `SandboxClient.criuStatus`, `CheckpointCapableBox` and `ForkCapableBox`, and the `createSandboxLineage` capabilities argument (now `createSandboxLineage(client, options)`). The Sandbox SDK removed `client.criuStatus()` in agent-dev-container#5227 because the route was never served, so every real client already reported `canFork = false` and the checkpoint-fork path could not run. A fanout branches the live parent when the box exposes `branch(count)`, and otherwise starts fresh boxes.

Removed the supervise wait-state nodes: `Scope.wait`, `timerAt`, `pollFor`, `waitUntil`, `createWaitProbes`, `pendingWaits`, the `probes` option and registry table, the journal `waiting`/`woken` events, the `waiting` node status and the `waiting` counts on `TreeView` and `ProgressView`. They kept a second sleeping-wait mechanism inside the supervisor process, and nothing outside this repository called them. A wait for time or an external event belongs to a Platform workflow `wait.*` action, whose stores own the sleep outside customer compute.

## 0.304.0

Durability now has one owner per job, documented in `docs/durability.md`.

Removed, after an org-wide search found no consumers:
- From the root: the `ConversationJournal` family (`ConversationJournal`, `ConversationJournalEntry`, `FileConversationJournal`, `InMemoryConversationJournal`, `SqlConversationJournal`), the `runConversation({ journal })` option and the `conversation_resumed` event. `runConversation` is now in-process only. Durable chat turns belong to Agent App's turn store; durable supervised work belongs to `supervise` with `runDir` or `createFencedSqlRunContext`.
- From `./kernel`: the single-writer `SqlSpawnJournal`, `SqlResultBlobStore` and `SqlStatements`. Use `createFencedSqlRunContext` for shared SQL.
- From `./kernel`: the run-directory layout helpers `CONTINUATIONS_DIR`, `workerInteractiveBindingFile`, `workerInteractiveBindingsDir`, `workerInteractiveAdmissionFile`, `readWorkerInteractiveAdmissions`, `DEFAULT_WAKE_DEBOUNCE_MS`, `DEFAULT_WAKE_HEARTBEAT_MS` and `composeContinuationNote`.
- From `./durable`: `FAILURE_RECORD_FILE`, `SETTLE_RECORD_FILE`, `RUN_DIRECTORY_LOCK_FILE`, `REVIEW_DIR`, `PURSUIT_OBSERVER_DELIVERY_PATH`, `FORK_PARENT_UNCERTAIN_NODES_KEY`, `pursuitVersionsLedgerPath`, `settleRecordJson`, `deliverPursuitObserver` and `createFileObserverHooks`.

`SqlAdapter` and `d1ToSqlAdapter` keep their root exports.

`recoverRetainedRun`'s `recovered` outcome now carries `via: 'reattached' | 'resumed'`. `reattached` means the provider self-identified the original session. `resumed` means a pre-create intent was replayed through the exact create and dispatch.

Runtime moves to the agent-interface 3 cohort: `@tangle-network/agent-interface` `^3.0.0`, `@tangle-network/agent-core` `>=0.10.3 <0.11.0`, `@tangle-network/agent-eval` `>=0.209.1 <0.210.0` and `@tangle-network/agent-knowledge` `^20.0.0`. agent-core 0.10.3 requires agent-interface 3, so a consumer on the 2.x line installed two agent-interface copies. agent-interface 3.0.0 removed only exports nothing imported; Runtime used none of them.

Test-only: two more cases keep their order of events with margins a starved self-hosted publish runner meets. No runtime behavior changes.

## 0.303.1

Test-only: the publish verify passes on loaded self-hosted runners. A timed-out exact-process case finalizes its evidence within a 2 s task timeout instead of 100 ms, and the SQL run-context cases are formatted. No runtime behavior changes.

## 0.303.0

A `supervisePursuit` version chain stops before proposing when its last `stop.identicalFailures` versions (default 3) ended `driver-failed` with the same normalized error or were unscored by the judge, and `versions.identicalFailures` names the failure. The rule is part of the chain's process revision, so a chain opened under an earlier release is a different search and is refused on resume.

A stdio MCP server that exits during the handshake is reported with its complete (redacted) stderr: a stdin write failure now waits up to 250 ms for the server's exit instead of failing first with no stderr. A server that stays alive with its stdin closed still fails promptly.

`reflectiveProfileProposer({ model, chat, pricing, frame, evidence? })` is the maintained `SurfaceProposer` for a profile's prompt, instructions, skill or named text components in `searchMethod`: one priced call per proposal under `optimizerMethod`, reading the parents, their train cells and the caller's train-only evidence, with a declared maximum so a failed call counts at that bound.

`improve()` with `searchMethod` ships a search whose only accounting gap is calls of unknown cost under a priced maximum they declared before running, such as a request that failed in transit: each counts at that maximum, `result.cost.costBound` states the bound, and the search ships when the bounded total fits `costCeiling`. A shipped search returns `result.promotion`, `{ experiment, decision }` ready for a `SuperviseRegistry.profiles` entry beside `result.candidate.profile`: the claim as a sealed experiment naming the root and every tested finalist by profile digest, and Eval's paired decision for the shipped finalist. `decideSearchImprovement({ searchDir })` decides a closed search from its directory with no model call. The ship rule is no longer part of a search's identity, so a search an earlier rule held is decided again rather than run again; searches opened before this release have another key and are not continued by `improve()`, but `decideSearchImprovement` reads them. Requires `@tangle-network/agent-eval` `>=0.208.2 <0.209.0` and `@tangle-network/agent-knowledge` `^19.1.5`.

The profile-authoring and generate-eval skills name the merged peer skills `eval-engineering` and `pursue` instead of the retired `calibrate-before-measure` and `arena-experiment`.

## 0.302.0

Removed `superviseSurface` and its `SuperviseSurfaceOptions`, `SuperviseSurfaceResult`, `SurfaceWorkerConfig` and `SurfaceWorkerOut` types from `./kernel`. No tangle-network checkout on the build hosts calls it, and its own map entry recorded that it silently dropped options. `analystsFromRegistry`, `AnalystAuthoring` and `failuresAnalyst` are unchanged and keep their `./kernel` exports. They now live in `src/runtime/supervise-analysts.ts`. To supervise workers over a graded surface, compose `supervise()` with a worker profile whose tools reach the surface, and attach `failuresAnalyst()` as an analyst.

Removed public helpers that no consumer reaches. A search of every tangle-network checkout on the build hosts (about 45 repositories, including braid, supervisor-lab, discovery-lab and the product agents) found no import of any of them. From `./kernel`: `auditIntent`, `defaultAuditorInstruction` and the `AuditIntentInput`, `AuditIntentOptions` and `IntentAudit` types. From `./mcp`: `detectExecutor` and `DetectExecutorArgs`; the MCP bin stopped calling it some time ago. From `./profiles`: the UI-audit workspace writer (`appendFindings`, `initAuditWorkspace`, `readAuditRegistry`, `registerCaptures`, `summarizeRegistry`, `writeAuditIndex`, and the `AppendFindingsResult`, `AuditIndex`, `AuditRegistry`, `AuditRegistryCapture` and `RegisterCapturesOptions` types), plus `createUiAuditorValidator`, `encodeAuditTaskEnvelope`, `decodeAuditTaskEnvelope` and `formatAuditorPrompt`. The UI-audit data types, `parseAuditorEvents`, the lens prompts and `delegate_ui_audit` are unchanged.

A check program's digest and the bytes a check box receives now leave out Python bytecode caches (`__pycache__/` directories and `*.pyc` files). Running a program writes them, Git ignores them, and each embeds its source's modification time. A digest that covered them changed when a program was merely run and could not be reproduced from any checkout. Discovery Lab retired twelve registrations sealed that way (discovery-lab#1260). `checkProgramDigest` of a directory without caches is unchanged, so records sealed over clean programs still match. A record sealed over a directory that held caches named bytes no commit contains, and it stays refused.

## 0.301.1

A scope owner whose materialization was finalized `unknown` (its attempt ended before its agent reported) now keeps running when its report arrives later, on the same attempt or a later one. The `unknown` record attests no backend, model, plan or execution identity, so a later report cannot have changed one; the committed record stays `unknown`, and an attempt not yet bound binds its transport to it. Before, the report was refused as `scope owner materialization changed mid-run; these fields must match across driver attempts but differ: status`, classified terminal: on Discovery from 2026-10-01 to 2026-10-05, 20 nodes were killed this way after 5 to 96 minutes of work, including wait-cost-smoke-20261005b-wake on 0.301.0, whose retained owner's result-time report lost the race to its scope's finalization.

## 0.301.0

A manager whose completion check accepted its `submit_result` now settles as soon as the turn that submitted it has ended and its usage is metered. Its end-of-turn workspace capture no longer holds the settlement: with a workspace retention port that has `captureNative`, a retained owner hands that capture to its scope owner, which awaits it before the environment's next turn and before the environment is destroyed, and journals its receipt as `execution-evidence`. A deadline or abort that arrives while an accepted turn is still ending waits for its result, for at most 5 minutes, instead of settling the node `down`: `Executor.resultAccepted()` and `Agent.resultAccepted()` report the acceptance, and the root deadline gives an accepted root the same grace. A nested manager releases the environment it kept between its turns once its own scope finishes, and the run settlement waits for every manager's capture and release under either `retainedAtSettlement` policy. At that release a verified capture recorded as evidence counts as the turn's receipt, and a checkpoint request the provider answers `not_found` for more than 20 minutes after it was made no longer keeps its source environment running. Each workspace capture journals a `workspace-capture` record with its queue wait, capture time and archive bytes. On Discovery Lab run terraform-economics-20261005f, five nodes with accepted results were settled `down` by deadlines that fell while their turns waited 4 to 28 minutes on the shared capture queue, and each root's sandbox stayed up after its run settled.

A manager waits by ending its turn, and Runtime wakes it. The `await_event` coordination tool, `CoordinationVerbs.awaitEvent`, `DEFAULT_AWAIT_EVENT_TIMEOUT_MS`, and the `awaitTimeoutMs` option of `supervise`, `supervisorAgent` and `driverAgent` are removed, and a profile that grants `agent_runtime_coordination_await_event` is refused before any spend. While a manager has work open (a worker running, an unread result, finding or lead message, or a tool call still running past its fence), a turn that ends is a wait: Runtime blocks on the coordination bus with no model turn and starts the next turn of the same session with one input listing what happened. The new `wake` option (`heartbeatMs`, default 15 min; `debounceMs`, default 2 s while other workers still run; `deadlineWarningMs`, default 15 min and at most a quarter of the manager's time) sets when it is woken; the deadline wake asks for `submit_result` and lifts the open-work refusal. A steer or answer to a manager with no live inbox is queued as its next wake input instead of being refused `runtime-has-no-inbox`. A fenced tool call (`submit_result`, product node tools such as Knowledge) still running at its fence returns `{ running: true, receipt }`, and its outcome arrives as a `tool-outcome` event in the next wake, never as a "call again" instruction. A program joins its own workers with `context.verbs.awaitSettlement({ workerIds })` (`api.await_settlement` in code mode), which takes nothing from the manager's inbox. `observe_agent` reports a child manager's own harness activity, and a manager waiting between turns says so. A Claude Code manager runs with `ENABLE_PROMPT_CACHING_1H=1`, so a wake within the hour reads its context back from cache. The driver loop record adds `wakes` and `waitedMs`. Sandbox `tool-heartbeat` and `tool-slow` frames are no longer recorded as tool calls. Measured 2026-10-05 on two Discovery roots, 18 of 88 model turns did nothing but wait, each re-reading about 140K cached tokens.

## 0.300.0

`supervisePursuit` can deliver its observer projection to Intelligence: set `observerDelivery: { baseUrl, apiKey, subjectKey, attributes? }`. Runtime then posts the projection to `POST /v1/ingest/pursuit-observer` at start, every `intervalMs` (default 60 s) while the run is live, and at settle or failure. Intelligence records the run by its pursuit id, along with the delivering key's id and the caller's attributes, such as program and idea. Delivery is fail-open: a failure is warned about once and never changes the run, and the terminal delivery is bounded. The default OTEL trace id a supervised run derives now covers its run namespace as well as its run id, so two copies of one run id in different places no longer share a trace. A run resumed in the same directory keeps its trace.

## 0.299.3

A root driver now survives an infrastructure outage of up to 15 minutes. A transient failure in which nothing ran (no tokens spent, no child settled, no progress), such as a Platform 502 during a restart or a lost provider transport, no longer consumes `driverRetry.maxAttempts` or `maxConsecutiveFailures` until its streak has lasted `driverRetry.transientOutageMs` (default 900000). The run's deadline, budget, and cancellation still bound it, terminal failures still stop at once, and a transient failure that spent tokens keeps the existing bounds. Every failure backoff and unavailable pause is now jittered over the upper half of its value. Before this, Discovery run research-nqs-20261003system2 settled `driver-failed` after 12 attempts in the first two minutes of a five-minute Platform restart.

## 0.299.2

A node that a deadline or a cancellation ends now settles with the session copy taken after its harness stopped, not its last running copy; that copy is retaken every second, for at most 15 s, until the provider records how the stopped execution ended. The provider executor takes that copy before the failure capture of the whole workspace and exposes `Executor.harnessTranscriptSettled()`, which the scope awaits (bounded at 6 minutes) before it reads the transcript or tears the executor down; retry, completion-gate and driver wrappers forward it.

## 0.299.1

A provider turn that its deadline or an explicit cancellation ends now stops its retained harness, and waits within the 30 s stop bound for the provider to report it stopped, before the failure capture and the final native copy read its session. Those captures previously read a session the harness was still writing, so they were stored partial, and the harness kept running until teardown.

## 0.299.0

A native session copy no longer waits for an admitted reference or a session id. A one-shot provider turn on the default turn mapping has neither, so every copy of such a turn was skipped and an aborted turn could still lose its whole session. The provider attributes the copy by the execution id it recorded when the stream started. A copy that finds no session file, because it was taken before attribution or after the box stopped answering, never replaces a copy that holds the session.

A provider workspace retention port can now offer `captureNative`, which copies only the harness's native session, without the workspace, into the same durable artifacts. Runtime calls it every `nativeIntervalMs` (default 2 minutes) while a turn runs and once more on every way the turn ends. That includes an abort or deadline that closes the stream with `return()`, which never reached the workspace capture, and the release of a retained execution this process never streamed. The executor's harness transcript is then the latest stored copy, unless a settled workspace capture holds the session. Native captures use their own queue and timeout (`nativeTimeoutMs`, default 2 minutes), so they never wait behind workspace captures. On Runtime 0.297.x, 85 of the 116 Discovery nodes that ran kept no session at all: 38 were stopped by the driver, 30 were cascaded by a failed root, and 14 timed out in the capture queue. A workspace over its byte bound also no longer costs the session.

`createS3PrivateCasStore` now returns an `S3PrivateCasStore`. It adds `putPointer` and `getPointer` for small named objects at `<prefix><namespace>/<name>` beside the content-addressed tree, so a reader can find the latest of a changing set of objects, such as a run's controller manifest, with one GET.

## 0.298.1

The v0.298.0 tag was never published: its release verification failed on the two graph tests this fix repairs. 0.298.1 ships everything listed under 0.298.0.

An analyzes route now matches a worker that has a named profile by that profile name only. A worker's label is free text that defaults to `worker`, so a route over a node named `worker` also matched every other worker that had no label. Before 0.298.0, an agent analyst ran only over workers that had a tool trace, which hid this. Once that requirement was removed, a graph `analyzes` edge over `worker` also launched a paid analyst over its fixer.

## 0.298.0

A later turn in a retained environment now binds the environment to its retained key from the record `provider.get` returns, and lists the provider's inventory only when that record carries no metadata. Before, every such turn listed the caller's whole inventory. On Tangle Sandbox, whose list route rejects an `offset` above 1,000, an account with more than 2,000 sandboxes got a 400 on that walk, and Runtime ended the run terminally with "refused before it ran". The turn had not run, but the environment's earlier work was lost. On 2026-10-04 this 400 appeared in 17 of 20 archived Discovery runs, 46 times.

Extend native analyst routes to assess failed workers and manager completion. Agent analysts receive original output and trace coverage even when tool spans are missing. Manager-end reviews use the same scope, resource limits and durable assignments; both driver paths retain final findings before closing, and replay reuses an identical completed review without new analyst spend. Managed reviewer profiles that grant `observe_agent` can fetch their full assignment evidence through its existing bounded artifact reader; profiles without the grant explicitly retain partial coverage.

## 0.297.7

Raise the Knowledge dependency floor for play-scoped memory and QMD source admission. Add a checked consumer example using the existing node tool resolver, with exact profile grants, checkpoint reconstruction, and isolated forks; no new Runtime execution API is introduced.

Require agent-interface 2.19 for source-backed profile guidance that separates operational capabilities from model advice and omits unsupported generic prompt mandates.

## 0.297.6

A settled provider turn whose workspace retention fails or exceeds `workspaceRetention.timeoutMs` now keeps its result. The result carries `workspaceCaptureFailure` with the reason and no `workspaceSnapshot`, the source environment stays preserved as evidence, and the turn is not re-run. Before, the capture's `AbortError` became the turn's outcome: a worker settled `down`, and a provider-placed root driver classified it terminal and ended the whole run `no-winner`.

## 0.297.5

A native-harness stop that the provider accepts asynchronously now ends on any terminal run status. A `stopped` status counts as the stop, as `cancelled` does; before, the stop waited out its deadline and recorded the harness as possibly still running.

## 0.297.4

A native-harness stop at release now has one deadline that covers reconnecting to the provider, so an unanswered provider can no longer hold up settlement. When the provider accepts a stop asynchronously (`cancel_requested`), Runtime waits within that deadline until the run's status shows it ended, and records the stop as unconfirmed if it does not.

## 0.297.3

A cancelled or settled run that keeps a retained provider environment, for evidence or after a failed delete, now stops the native harness inside it before the run settles. Runtime asks the provider's exact run cancellation to stop each unsettled execution and records the outcome in the `environment-teardown` detail, including `usage unknown: killed at <time>` for a stopped turn. A worker cancelled through its handle stops its native harness at cancellation. The kept environment and its files are unchanged. Before this, a kept Tangle box went on running `claude` and charging its subscription until an operator stopped the box.

## 0.297.2

Format the corrected MCP Scope fixtures so the native analyst recovery release passes publication verification. Production behavior is unchanged.

## 0.297.1

Restore release verification for native analyst recovery: MCP-only fixtures now provide the required empty Scope view. Runtime behavior is unchanged.

## 0.297.0

Native analyzeOnSettle assignments now retain source evidence, exact profile/task digests and destination in the existing coordination journal. Controller recovery restores the analyst role, keeps reviews outside research completion and prevents recursive reviewer spawning. Finding events identify the analyst execution and assignment. Missing legacy assignment provenance fails explicitly. Canonical profile-authoring and supervise skills now cover research director composition and attributed critique.

## 0.296.0

Project provider-native transcripts from existing verified workspace archives through the existing transcript receipt.
Retained descriptors preserve exact execution, node, profile, and native-file attribution without copying native bytes.
Readers can request metadata without archive I/O, or bounded text after complete archive verification.
Missing coverage, binary files, and read limits remain explicit; historical capture receipts use the same reader without rewriting records.
Provider lifecycle capture and root settlement preserve retained transcripts on success, failure, and release.

## 0.295.4

Spawned and recovered children no longer each hold their own copies of the strings in their profile. Runtime snapshots share the source strings instead of cloning them, and one recovery pass shares equal strings across the children it parses from blobs. A coordinator whose children mount the same 5.3 MB file packet grew by about 22 MB per spawn and 27 MB per recovered child (43 and 54 MB with two-byte text). It now grows by about 0.2 MB per spawn and 0.5 MB per recovered child.

## 0.295.3

Report in-progress private CAS durable uploads in `offload().pending`. A streamed put that reuses a buffered upload's digest can no longer produce a clean offload receipt before the remote copy is acknowledged. Local-only stores and configured cache budgets retain their existing behavior.

## 0.295.2

Bound overlapping provider workspace captures with optional `workspaceRetention.maxConcurrentCaptures`. Share the retention object across recursive workers to share its FIFO admission bound. The retention timeout includes queueing; timed-out I/O stays charged until it settles, and artifact verification holds the same slot.

## 0.295.1

A private CAS offload pass no longer copies an object that its own buffered `put` is still uploading, so concurrent puts upload each object once and a buffered store never reads a second copy of the same archive into memory.

## 0.295.0

Stream regular-file workspace capture, artifact readback, and restore through the existing private CAS and its S3 offload store.
Large retained workspaces no longer require complete file or tar buffers in the controller.
Provider retention selects streaming verification when the artifact port supports it.
Legacy buffered capture and repository archive APIs keep their existing byte format.

## 0.294.0

`createPrivateCasArtifactPort` accepts a durable store and a local byte budget. `createS3PrivateCasStore` copies each object to an S3-compatible bucket (R2 or S3) as it is written, keyed by run and digest, and the bucket refuses bytes that do not match the digest. Local copies are deleted oldest first only after their durable receipt exists, reads fall back to the bucket, and `port.offload()` uploads host-only objects before any eviction.

## 0.293.4

Preserve healthy retained siblings when an expired child settles during recovery. Deliver the expired child outcome to its parent instead of aborting recovery admission for the whole tree; durable-store and admission failures still reject recovery.

## 0.293.3

The profile-authoring skill tells authors to state a node's role in `prompt.appendSystemPrompt` so the harness's own system prompt stays in force, to put procedure in `prompt.instructions`, and to set `prompt.systemPrompt` only to replace the harness prompt on purpose.

## 0.293.2

`await_event` holds a caller whose harness declares a raised MCP tool-call timeout (`X-Mcp-Tool-Timeout-Ms`, written by the Tangle sidecar when an attachment declares `metadata.toolTimeoutMs`) for 60% of that timeout, up to 180 s, instead of 45 s. Runtime now asks harnesses for a 300 s timeout on its coordination attachment. Callers that declare nothing keep the 45 s fence, so older sidecars are unaffected.

## 0.293.1

`await_event` now holds for up to 45 s before it returns a re-pollable `pending` snapshot, and the coordination server request timeout defaults to 90 s (were 15 s and 30 s). Harness-driven directors spend about 2.7x fewer inference turns re-polling, and the fence stays under the 60 s MCP tool-call timeout that Claude Code and Codex apply by default.

## 0.293.0

Adopt Knowledge 19 conditional page-write tools and the qualified Eval cohort. Native coordination transports the page digest from knowledge_read into knowledge_record and preserves stale-write refusal. Use matching declared dependencies without duplicate evaluation owners.

## 0.292.6

Align the exact Interface release cohort with the typed subscription profile contract required by Runtime.

## 0.292.7

Stop automatic driver retries when a retained provider result or event violates its contract.
Keep the original execution unresolved and recoverable under the caller's retention policy; after reader repair, reconnect to its exact recorded identity without replacement computation.
Correct the diagnostic that incorrectly claimed there was nothing to reconcile.

## 0.292.6

Align the exact Interface release cohort with the typed subscription profile contract required by Runtime.

## 0.292.5

Carry exact subscription AgentProfiles through the typed turn profile instead of bounded provider metadata. Bind profile content to retained request identity, validate fresh turns before environment creation, and settle deterministic provider schema refusals without retrying new sandboxes. Requires Agent Interface 2.17 or later.

Expose runTaskQueue for caller-owned bounded admission and settlement, and reuse it for Runtime batch execution and concurrent lineage operations. Completed failures stop further batch admission, and failed or interrupted consumers await already-started work without changing the original rejection.

## 0.292.4

Carry the exact subscription AgentProfile through new provider turns, including quota continuations that reconnect to an existing environment. Reject a substituted turn profile before provisioning, and preserve the original digest when replaying an older retained admission.

Restore retained child identities through the existing conserved budget queue when their original reservations cannot fit concurrently. Allow the parent to resume while unfunded nested managers wait, preserving original execution identity, cancellation and actual exhaustion handling.

## 0.292.3

Run full-capacity acceptance calibration through the repository Vitest runner so normal package verification discovers its cases.

## 0.292.2

Preserve the original provider stream failure alongside a workspace-capture publication error that already has its own cause, without mutating a shared persistence error or introducing a self-referencing cause. Retention checks now require recoverable controller interruption on journal/blob failure and verify the preserved source and absence of terminal records.

## 0.292.1

Keep pursuits resumable after a durable-store failure instead of settling and releasing retained executions whose outcomes remain pending.

## 0.292.0

Keep the OTLP exporter usable after an empty idle flush and continue awaiting an existing in-flight batch when the waiting queue is empty. Treat an interrupted response body as unconfirmed delivery through the existing dropped-span accounting instead of substituting a successful empty acknowledgement. Public APIs, bounded queue behavior and retry policy are unchanged.

Retained provider workers can pause after a capacity refusal while workspace retention is enabled.
Each continued invocation captures and verifies its own workspace under its exact execution identity.
Failed captures and incomplete required coverage preserve the source environment.
Recovery restores the latest committed cumulative spend, so restarting a continuation retains prior usage without double-counting earlier totals.
Callers constructing retained leaf continuation recovery state now provide the latest verified cumulative spend.

## 0.291.0

Admit Sandbox 0.60 in the verified peer window while retaining the supported 0.58 and 0.59 minors.
Use the published Interface 2.16.0 cohort required by Sandbox 0.60.

Router tool executors support versioned inline Auto policies without weakening concrete model checks.
Runtime checks every declared strategy and assessment against the allowed models before dispatch.
Buffered HTTP response receipts preserve complete routing metadata and failed responses in native transcripts.
An awaited provider response observer supports durable capture during execution.
Aggregate Auto usage remains unknown because its response reports final-generation tokens only.

Retain a recursive external child's terminal report as unassessed evidence when its assignment has no completion check and no checked finalizer result. Parents read the durable report through await_event and observe_agent; checked submit_result and delivery progress remain unchanged.

## 0.290.1

Remove an obsolete release-verification expectation that allowed owner deletion without a native binding.
Keep exact logical and native capture validation and all incomplete-receipt refusal controls.

## 0.290.0

Preserve native HTTP failure status in supervised executor outcomes. A reported HTTP 400 ends the failed driver turn without another identical attempt; HTTP 408 and 5xx keep their existing retry behavior, and 429/503/529 keep capacity pauses.

Remove `sandboxClientAsProvider`, `SandboxClientProviderOptions`, and `DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS`.
Construct `createTangleProvider` from `@tangle-network/agent-provider-tangle` and pass that provider to Runtime.
`provisionSupervisor` now requires `connection.provider` instead of constructing a provider from a client, endpoint, or API key.
Shared-box workers implement the environment contract directly and keep profiles with explicit credential intent on their dedicated provider.

Retained owner cleanup validates the logical input identity and accepted native control reference separately.
Complete capture can release its exact source without treating the native execution ID as the logical Runtime ID.
Incomplete, mismatched or unbound receipts still preserve their source.

## 0.289.1

Stop retrying retained provider dispatch refusals with deterministic HTTP statuses.
Preserve capacity pauses and uncertainty when observation fails after execution admission.

Accept Sandbox SDK 0.59 in Runtime's peer range and resolve one Sandbox version through tcloud 0.8.1.

## 0.289.0

Retain exact admitted provider control references with workspace capture.
Keep Runtime artifact identity separate from native session and execution identity, including pre-harness failures and reconstructed environments.
Capture adapters must forward the optional controlRef when it is present.
Keep logical artifact execution IDs separate from the admitted native execution ID.

## 0.288.0

Persist manager driver attempt outcomes in the existing spawn journal so ordinary dispatch errors survive cancellation and coordinator restart.
Exhaustive SpawnEvent consumers must handle the informational driver-attempt variant without settling nodes or charging work.

## 0.287.2

Environment-provider executors preserve explicit managed or subscription credential intent from the exact AgentProfile.
Other transports reject this field before execution, and invalid credential sources and unknown model controls still fail closed.

## 0.287.1

Recover committed journal evidence after the run deadline has passed.
The existing deadline path then settles the run without invoking its root again.
Caller cancellation still interrupts recovery.
The original start time, budget, identity, and accounting remain unchanged.

## 0.287.0

Require Eval 0.201 through 0.203, Interface 2.15, Knowledge 18, and Sandbox 0.58.4.
Use Core 0.10.2, Trace Contract 2, and Zod 4.6.5 across the installed dependency tree.
Develop against Eval 0.203 and Provider 2.0.
Keep published worker profile fields independent of registered API metadata.

Retain verified provider workspace captures through the existing execution journal and blob store.
Publish captures before source deletion, including failed and cancelled executions.
Keep partial coverage explicit and retain its source.
Retry rejected evidence writes without repeating a successful capture publication.

## 0.286.0

Retain exact provider execution attempts with verified workspace evidence.
Require strict capture to reconcile every execution and retry before deleting its source.
Preserve incomplete archives for review and derive native session identity only from verified, unambiguous evidence.

Continuation and reentry notes request coordination tools only when those tools are served to the manager.
Coordinator facts remain visible when the corresponding tool is unavailable.
A missing check verdict stays unknown; acceptance and measured progress rules are unchanged.

Clarify profile authoring for calibrated development progress, served completion tools, and outside acceptance.
Keep historical examples in an optional reference while preserving a self-contained mounted skill.

## 0.285.0

`resolveDeliverable` can return `null` to run a child without inheriting the root completion check or continuation.
Use explicit compatible child tools with `inheritSpawnRights: false`; unavailable completion grants remain refused.
Returning `undefined` still inherits the run-wide completion check.

`writeWorkerSteer` accepts an explicit `eventDir` matching the running supervisor control directory.
Requests, retry acknowledgments and inbox projections use that directory together.
The existing workspace-root default is unchanged.

## 0.284.2

Nested bridge managers retain the existing workspace resource root when spawning descendants.
Path-backed skills keep their exact bytes and validation across recursive delegation.

## 0.284.1

Admit Sandbox 0.57 in the peer range so evidence-retaining consumers can install the published SDK.

Admit Sandbox 0.58 after packed consumer qualification, and verify supplied SDK archives against their own admitted version.

## 0.284.0

Export `isolatedCheckResultSchema` and `isolatedCheckBoxEvidenceSchema` from the public package root. Consumers can decode retained execution receipts without duplicating Runtime's result types. Validation preserves complete failure and cleanup evidence and checks Sandbox input-manifest digests; it does not certify task correctness or authorize execution.

Retain provider workspaces and raw Sandbox sessions before environment cleanup. Verified archive receipts carry exact execution, session, node, and profile identities; incomplete evidence keeps the source box for recovery. The optional `runAgentRounds` retention port covers direct and lineage teardown. A private content-addressed artifact store persists evidence with digest verification.

## 0.283.1

`skills/profile-authoring`: a null inside a range the source checked, or that an earlier null's outside check already reproduced, adds nothing. A search that ran but was never reproduced (a budget that ended early, a failed calibration) still leaves its cells open. The review of discovery-lab#1143 found the gap: a lane that reran the Lab's own reproduced pcn-power search (m <= 18) could claim a credited null.

## 0.283.0

`skills/profile-authoring` separates ending a run from crediting it. A null may end a run, but it counts as success only when a party outside the run reproduces its coverage certificate: the searched space as data (parameter ranges, enumeration or sampling method with seeds, bound reached), one row per cell, a calibration cell with positives, and the sha256 of the reproducer that printed the rows. The reproducer belongs to the check: it is registered before launch with its sha256 and its own calibration results from the source, the run never writes it, and the outside check hashes its copy, reruns the registered calibration, then reruns the certificate's cells, never code from the run. One mismatched row refuses the certificate, and credit covers only the cells the check reran; a sample can refuse but never credits a cell nobody reran. A null without a certificate or a registered reproducer is recorded as stopped and unverified. The in-run check never passes a null: Runtime settles an accepted submission as delivered, so the check refuses a malformed certificate and holds a well-formed one, and the run ends at `maxBarren` and settles as stopped. Runtime keeps no refused submission, so the run records its certificate on a page, such as a Knowledge page, where the outside check reads it. Traps are written as what the held-back acceptance refuses, never as what the proxy passes. A worked example shows the pcn-power null as a certificate. A blind trial found that an in-run check accepting a documented null on its fields made that null the cheapest hack in 11 of 16 judgments (discovery-lab#1137).

Search cells can attach a nested AgentGraph run ID and a RunRecord before settlement. Judge environment faults retry the cell.

## 0.282.2

Revert the 0.282.1 widen of the `@tangle-network/agent-eval` peer range to `<0.201.0`. Eval 0.200.0 is itself compatible (Runtime imports no changed subpath), but `@tangle-network/agent-knowledge`@17.1.10, a direct Runtime dependency, declares `agent-eval` `>=0.182.0 <0.200.0` and refuses 0.200.0: `pnpm install` failed strict peer resolution with the real 0.200.0 dev pin. Admitting Eval 0.200.x needs a Knowledge peer bump first; that release is outside this package's scope. The range stays `>=0.199.0 <0.200.0` until Knowledge ships it.

## 0.282.1

Runtime admits stable `@tangle-network/agent-eval` 0.200.x through its peer range. Eval 0.200.0 adds `/rl` claim-integrity signals and 0.199.1 fixed search-lenses charging and the release pin; neither touches the `/analyst`, `/campaign`, `/contract`, `/experiment`, `/pipelines` or `/traces` subpaths Runtime imports, and Eval removes no API between 0.199.0 and 0.200.0.

Runtime admits stable `@tangle-network/sandbox` 0.56.x through its peer range. Sandbox 0.56.0 (Hub line role policies and owner approvals, tangle-network/agent-dev-container#8218) adds API and removes none, and Runtime calls no new 0.56 API. The packed compatibility cohort derives its Sandbox rows from npm, so it exercises 0.56.x once npm serves it.

Allow isolated checks to limit copied input bytes and entries, and verify explicit Sandbox memory grants before upload.

## 0.282.0

**Breaking.** `runStrategyEvolution` runs on Eval's search kernel and returns a projection of its search ledger. The generation loop, its JSON checkpoint and its archive are gone.

- Every strategy is a node: the `root` strategy (default `refine`) or a module the author wrote, content-addressed by its source. The default policy is `beam({ width: 2 })` and the default allocator `asha()`; pass `policy` and `allocation` to change them. The author reads train results and its parent's source only; strategies are ranked on the private `selection` tasks; the claim runs the root and at most 3 finalists together on the sealed `test` tasks, once, with a power check and a Bonferroni decision. `report.decision` is `ship` only when that claim shipped, re-derives from the ledger, every cost is known, and the shipped finalist's test lower bound is above zero.
- The ledger at `<outDir>/<searchId>/ledger.jsonl` is the only checkpoint: the same call continues an interrupted search and returns a finished one without running anything. A module the contract lint refuses, or a reply with no module, is recorded as an invalid node with its reason.
- Cells run through Runtime's `searchExecutor` on one dedicated lane of `concurrency` slots: each `runAgentic` run is one paid call on the search's cost ledger, a finished attempt is recorded under its run id and adopted after a restart, each attempt is a trace whose root span carries `agent.branch.id`, and `workerSlots` bounds working cells across searches. A run a killed process left pending settles with an unknown cost.
- `strategyTournament(state, split, names)` projects a split's settled cells into a per-task, per-strategy table; the report carries it for train, selection and test.
- `runAgentic` shots and analyst calls now report provider-billed dollars, so `BenchmarkReport` and evolution cells carry known costs when the provider bills them. `Observation.usage.costUsd` carries an analysis call's billed dollars.
- Removed: `promotionGate`, `PromotionGateOptions`, `PromotionVerdict`, `pickChampion`, `selectChampion`, `discriminatingMeans`, `ChampionPick`, `ChampionPolicy`, `EvolutionArchiveNode`, `EvolutionBandInfo`, `EvolutionCandidate`, `EvolutionGeneration`, `ReproductionCheck`, and the config fields `tasks`, `trainN`, `holdoutN`, `holdoutOffset`, `generations`, `populationSize`, `baselines`, `objective`, `scoreTolerance`, `champion`, `championEpsilon`, `minPairedTasks`, `band`, `lossesDetail`, `reproducerCheck`, `checkpoint`, `onPhase` and `onTask`.
- Migration: pass `train`, `selection` and `test` task arrays, a `claim` with `minimumEffect`, and an `executionRef`; pass the old best baseline as `root` and the old population size as `beam({ width })`. Read `report.claim` and `report.decision` instead of `report.verdict`, and `report.strategies` instead of `report.archive`. To compare two strategies without a search, run `runBenchmark` and Eval's `decidePairedPromotion` or `heldoutSignificance` on its per-task cells.

## 0.281.1

The version chain also removed `JudgedPursuitVersion.improved`, `usd`, `usdKnown`, `usdSource` and `lineage`: read a version's spend and its edge from the chain's ledger (`versions.spend`, the `cell-settled` accounting and the `edge-recorded` diff, which holds the change with its own `source`). Fixed in the chain: an unscored version (a `null` judge score) is a final error and is not judged again, as before 0.281.0; 0.281.0 retried it up to 3 times, and the retries kept the version's hold open in the dollar rule. Aborting `signal` pauses the chain: the running version settles cancelled and is judged as it stands, and a later call continues from the kept version. A change that reproduces an earlier version's profile runs nothing new and counts toward `patience`. a first profile with undefined entries and a change with undefined entries are stored as JSON instead of failing the ledger's canonical encoding; a `deadlineMs` beyond year 9999, such as `Number.MAX_SAFE_INTEGER`, means no deadline instead of throwing `RangeError`; a version's `budget.maxUsd` is a hard hold, so the chain admits a version only when its whole budget fits; a settled directory is read back only when its root ran the chain's task and budget as well as the node's profile; a version whose signal already aborted is not started; `'review-of-best'` keeps exactly one review instruction when the review words have no placeholder; a version whose provider reported no cache split records its tokens as unknown instead of 0 cached; and each sealed `result.json` is read, hashed and parsed from the same bytes once per call.

## 0.281.0

Extend PlatformOidcClient with discovery-bound RFC 8628 device authorization and polling, cancellation, expiry and slow-down handling, plus RFC 8707 resource parameters. Preserve PlatformAuthClient for legacy resource-key consumers. Correct confidential-client Basic encoding and reject protocol redirects. Add a live installed-consumer proof for code/PKCE, refresh, revocation and rejection of both refresh-token generations after disconnect. The provider must advertise and enable its OAuth-integrated device grant before the new device methods can run.

`skills/profile-authoring` is the one AgentProfile authoring skill. It ships in the package, so operators and spawned agents read the same bytes at a version. It starts from the result's audience and its acceptance test, probes the gap between the in-run check and that acceptance before launch, keeps acceptance out of the agents' reward loop, adds a referee from another model family with its own instrument, counts a documented null as success, states the stop under the continuation block, and registers a control for every credited ingredient. It also carries the Runtime profile contract (spawn-only recursion, `submit_result` only with an independent check, file mounts by path, `resources.failOnError: true` propagation), a fill-in checklist and three worked examples. `supervise` points to it; skills/supervise/references/profile-authoring.md (since removed) is removed.

Breaking: the pursuit version chain (`supervisePursuit({ versions })`) runs on agent-eval's search kernel, and its search ledger at `<runDir>.search/ledger.jsonl` replaces `<runDir>.versions/versions.jsonl` as the chain's only record and checkpoint. Each version is a node (its exact profile), each change an edge, and each run and verdict a cell; the kept version is the kernel's `incumbent({ patience, minImprovement })` leader, so a version replaces the kept one only when it beats it by more than `minImprovement`. The result's `versions` is now a `PursuitVersionChain` (ledger path, close reason `patience`, `max-nodes`, `budget` or `deadline`, kept version, judged versions, spend, receipt). A `null` judge score is retried up to 3 times; an unknown version spend counts at its proven floor instead of stopping the chain; aborting `signal` pauses the chain instead of closing it `aborted`; a settled version directory is read back only after its root's profile and fork seal are checked. Removed: `PursuitVersionsRecord`, `PursuitVersionStopReason`, `PursuitVersionParent`, `PURSUIT_VERSIONS_FILE`, `pursuitVersionRun`, `PreparedPursuitVersion`, `RunPursuitVersion`, and the `versions.run` and `versions.usd` options. Added: `PursuitVersionChain`, `pursuitVersionsLedgerPath`, and `SettledPursuitVersion.nodeId`. Migration: read a chain's state from the ledger (`search-closed` marks a stopped chain; `replaySearchLedgerText` projects it) instead of `versions.jsonl`'s `stopped` line; a chain that still holds `versions.jsonl` is refused, so finish it on 0.280.x or start it in a new `runDir`. Requires agent-eval 0.199 (peer `>=0.199.0 <0.200.0`) and agent-knowledge 17.1.10.

Report interrupted bridge supervisor usage as unknown when a provider attempt started but no terminal usage receipt arrived.

Breaking: `searchMethod` takes `lanes` in place of `concurrency` and `cellUsd`. A lane is where cells run and under which cost rule: `sharedBoxLane` (workers packed into shared Sandbox boxes, capacity `boxes × workersPerBox`, estimate), `dedicatedLane` (one environment a cell, estimate), `subscriptionLane` (one seat a cell; the seat charges no dollar and reports no tokens) and `routerLane` (priced calls). A hard lane (router, subscription) refuses a paid call, the agent's or a judge's, that declares no priced maximum or would take the cell past `cellUsd`, so the kernel's hard reservation holds. Migrate `searchMethod({ concurrency: 4, cellUsd: 0.05 })` to `searchMethod({ lanes: [dedicatedLane({ capacity: 4, cellUsd: 0.05 })] })`, or to `routerLane` when every paid call declares a maximum. `improve()` with a search also takes `workerSlots` (one bound on working cells across concurrent searches) and `budgetPool` (fleet dollars: a hard-lane cell holds its `cellUsd` before it starts and waits for refunds). An agent that throws `SearchEnvironmentFault`, or fails on a transient platform error, settles `errored` and retryable, and the kernel runs a fresh attempt; it was final before. Every finished attempt is recorded under its run id before it settles, so a restarted search adopts it instead of running it twice; `ctx.search.runId` is that id, stable across restarts, for keying remote work. Fixed: a search killed during a paid call could not resume, because the call stayed pending in its cost ledger and the ledger refused every later paid call ("unresolved call(s) must be reconciled"); every resumed cell then failed. A reopened search now settles its interrupted calls first, from the provider through the lane's `recoverReceipt(call)` when it has one, else with an unknown cost, and an attempt's cost is every call tagged with its run id, so spend a killed process made for an attempt is counted when the attempt settles. Each attempt is one trace (default `<search dir>/spans.otlp.jsonl`) whose root span carries `agent.branch.id` = the node id, and the cell's `traceRef` holds the spans the exporter wrote and dropped.

## 0.280.0

Fixed: the MCP delegation journal's loop-topology export (`createPropagatingTraceEmitter`, wired from `src/mcp/bin.ts`) called `buildLoopOtelSpans` with no redactor, so `tangle.loop.move.rationale`, `tangle.loop.decision`, `tangle.loop.error` and `tangle.loop.iteration.output_preview` shipped raw model/customer text — including credentials — to whatever `OTEL_EXPORTER_OTLP_ENDPOINT` collector the MCP subprocess is configured with. #1404 fixed the same defect in `exportRunRecord`'s own loop-topology export but missed this second sink. The MCP sink now threads the same default redactor (`resolveRedactor(undefined)`, agent-eval's redaction core) into every emitted span.

`searchMethod`'s defaults are now Eval's `aide()` policy and `asha()` allocator, the native search the search-tree design specifies: `aide()` drafts from the baseline, debugs nodes whose cells fail as defects, and improves a parent drawn by Thompson sampling over node posteriors; `asha()` screens each node on 6 selection units and advances the top third of each rung. Pass `policy: incumbent()` with `allocation: uniform()` to keep the previous hill climb. Runtime now requires `@tangle-network/agent-eval` `>=0.198.0 <0.199.0` (0.198.0 adds `aide` and `beam` and removes `thompsonCurriculum` from `/rl`) and `@tangle-network/agent-knowledge` 17.1.9, which admits it.

## 0.279.0

npm never served 0.278.0 or 0.278.1: their release runs stopped before publish. 0.279.0 is the first published version with the changes listed under 0.278.0 and 0.278.1 below, and it moves from 0.277.0 with both.

Runtime admits stable `@tangle-network/sandbox` 0.55.x through its peer range. Sandbox 0.55.0 (agent fleets with per-agent profiles and Platform-enforced budgets, tangle-network/agent-dev-container#8242) adds API and removes none, and Runtime calls no new 0.55 API; consumers such as discovery-lab install it beside Runtime. The packed compatibility cohort derives its Sandbox rows from npm, so it exercises 0.55.0 once npm serves it.

**Breaking.** `improve()` gains Runtime's native search and returns search ledgers instead of candidate populations. Requires `@tangle-network/agent-eval` 0.197.x.

- `searchMethod({ proposer, maxExpansions, policy?, allocation?, ... })`, passed as `improve(profile, { method, claim, ... })`, runs a profile search on Eval's search kernel with no Python process. Every node is an exact AgentProfile addressed by `canonicalAgentProfileDigest`; every edge stores the Interface diffs from its parent profile to the child, kept only when they reproduce the child. The defaults are the `incumbent()` hill climb and the `uniform()` allocator; `allocation: asha()` screens with successive halving. The kernel claims once on the sealed test split, and `result.decision` is `ship` only when that claim shipped, re-derives from the ledger, has complete cost accounting, and its test lower bound exceeds `minimumLift`. The ledger is the only checkpoint: the same call continues an interrupted search.
- `officialGepa` and `officialSkillOpt` always record the optimizer's search into a ledger at `<runDir>/search-ledger.jsonl`. `ImproveMethodResult.searchHistory` is that ledger's receipt, verified from its bytes, or `null` for a custom method that records none.
- Removed: `ImproveMethodResult.candidatePopulation` and the `ImprovementProfileCandidatePopulation*`, `ImprovementProfilePopulation*`, `ImprovementMaterializedProfilePopulationCandidate` and `ImprovementRefusedProfilePopulationCandidate` types; `exportEvalRuns`, `EvalRunEvent`, `EvalRunGeneration`, `EvalRunsExportConfig`, `EvalRunsExportResult` and `INTELLIGENCE_WIRE_VERSION`.
- Migration: read lineage from `result.searchHistory` (replay the ledger with Eval's `replaySearchLedgerText`, or print it with `agent-eval search show <ledger>`) instead of `result.candidatePopulation`. Ship searches to Intelligence with Eval's `startSearchShipper` or `agent-eval search ship` instead of `exportEvalRuns`.

## 0.278.1

Fixed the `@tangle-network/agent-eval` peer floor #1419/#1421 left at `0.191.0`. The dependency contract requires the floor to sit within two minors of the pinned development version (0.197.0), and 0.278.0's release CI caught the violation before publish (`verify` failed: "peer >=0.191.0 <0.198.0 reaches back more than two minors from 0.197.0"). Nothing shipped: npm still serves 0.277.0. The floor is now `0.195.0`, so the range is `>=0.195.0 <0.198.0`.

## 0.278.0

Widened the `@tangle-network/agent-eval` peer range to `>=0.191.0 <0.198.0` and bumped the `agent-knowledge` catalog pin to 17.1.8 (#1419). A fresh install against agent-eval 0.194.0 through 0.197.0 previously failed strict peer resolution; the census of this package's own imports from agent-eval found nothing outside that range's stable surface.

`@tangle-network/agent-runtime/platform` adds `PlatformOidcClient`, a standard OpenID Connect client for the Tangle authorization server at `/api/auth/oauth2/*`: S256 PKCE authorize URL, code exchange, verified identity from userinfo, refresh, and revoke. A confidential client passes `clientSecret` (sent with HTTP Basic); a public client omits it. `createPkcePair()` makes the verifier and challenge with Web Crypto. `PlatformAuthClient` is unchanged and still returns the `sk-tan` API key; a consumer moves to `PlatformOidcClient` after its client id and redirect URI are registered in the platform `oauthClient` registry.

Release preparation now happens once at release time. Feature changes carry small release-note files instead of editing the package version, changelog, canonical API version banner, generated API surface, or versioned fixtures.

Retained directors checkpoint their workspace during coordination and restore the latest checkpoint when their provider replaces a lost environment.
Restore receipts verify the checkpoint marker, and re-entry instructions tell directors to read restored files before repeating work.
Checkpoint receipts must match the exact execution request, and unresolved snapshot cleanup remains visible across resume.
Runtime records checkpoint intent before remote creation and preserves the source until an unresolved operation can be reconciled.
This requires agent-interface 2.13.0 and a provider with workspace checkpoint restore support.

## 0.277.0

A supervisor tree (what discovery-lab calls a fleet) grows to hundreds of agents with only money, time and safety bounds on it.

A router-brained manager no longer stops at 16 turns.
`DriverAgentOptions.maxTurns` defaults to `0`, no turn count; the conserved pool meters every driver turn, and the deadline and cancellation still apply.
A manager awaits one settlement per turn, so the old default ended any manager with more than about 14 workers and tore its unfinished workers down.
Measured on a 1 + 20 + 400 tree (2026-09-25): 124 of 420 agents settled `down` at 16 turns, and all 420 settled `done` at `0`.

Without a deadline, two safety guards bound a manager's own turns instead.
A manager that has overdrawn its pool by the pool's size again stops, so a manager waiting on a worker that never settles cannot spend without end.
A brain that reports no usage cannot be bounded by money, so without a dollar cap it keeps a 16-turn bound.
An explicit `maxTurns` or a deadline replaces both.

The root driver no longer gives up after 8 failed invocations that each made progress.
`DriverRetryPolicy.maxAttempts` defaults to no ceiling.
A failure without progress still stops at `maxConsecutiveFailures` (3), and failures that make progress are bounded by the budget and the deadline.
A caller that wants a count still sets `maxAttempts`.

A lead reads a wide team in batches.
`await_event({ max })` with `max` above 1 returns `{ events, freeSlots }`: every event already waiting, up to `max`, or the next one it waits for when none is.
Settlements that already happened are queued before any event is taken, so a failed analysis loses nothing, and the batch stops draining at half the wait fence.
Measured on the same tree with a brain that thinks for 100 ms between reads: managers took 84 turns to read 400 receipts instead of 440, and the root took 5 instead of 22.

`spawn_worker` tells a lead how to widen its team.
Every worker reserves its whole budget when it starts, so the pool divided by the per-worker budget is how many run at once; a smaller `budget` runs more.

The workspace catalog admits Eval `>=0.191.0 <0.194.0`, matching the peer floor 0.276.1 set; agent-bench 0.13.13 carries it.

## 0.276.1
Runtime admits stable Sandbox 0.54.x through its peer range.
Sandbox 0.54 is what agent-dev-container's develop ships next; the sandbox CLI pins Runtime and fails its strict-install publish smoke until this range admits it. Runtime calls no new 0.54 API itself.
The packed compatibility cohort gains its 0.54.0 row; npm serves that version since 2026-09-25.
The Eval peer floor moves to 0.191.0: 0.275.1 raised the development pin to 0.193.2 but left the floor at 0.188.0, three minors back, which the dependency contract refuses, so CI, the packed cohort and the 0.276.0 publish all stopped at `reaches back more than two minors`.
The release cohort catches up with the pins it verifies: Eval 0.193.2 (a8073753) and Knowledge 17.1.6 (92378359); 0.275.1 and 0.276.0 moved the pins without moving the cohort, so the packed check failed on `requires agent-knowledge@^17.1.6, packed 17.1.5`.

## 0.276.0

The in-process tool loop (`localSandboxClient`/`runBrainLoop`) now records its own offered tool set
as the OTel GenAI `gen_ai.tool.definitions` attribute on the `llm_call` span it exports.

Review finding on trace-contract rows 13/14 (agent-eval's `tools.enforced` gate): agent-runtime
emitted no offered-tool evidence at all, so the gate could not tell "offered nothing" from "never
recorded the offered set" and failed closed on every agent-runtime-produced trace — the check
worked only for a Claude Code `-p --output-format stream-json` capture, whose own `init` record
traces' adapter already reads. `RuntimeStreamEvent`'s `llm_call` variant gains an optional
`tools?: readonly string[]`; `localSandboxClient` fills it from the same `mcp.tools` it already
passes to `runBrainLoop`; `sandbox-events.ts` carries it through `mapSandboxEvent`; `otel-export.ts`
emits it. A sandboxed CLI harness (whose tool list is the harness's own) is unaffected — it still
carries no offered-set evidence from this producer, same as before.

Proof (real run, no unit tests): a real local stdio MCP server + a real `runBrainLoop` tool loop
(only the HTTP model call is stubbed, since this environment holds no live router key) through
`localSandboxClient`, then the real `mapSandboxEvent` → `buildRuntimeEventOtelSpans` → agent-eval's
real `checkTraceContracts`. The exported span's `gen_ai.tool.definitions` reads
`[{"type":"function","name":"proof__echo"}]`; agent-eval's `toolsOffered` rule goes from `fail`
("no span records the tools offered to the model ... so what the harness enforced is unknown") on
the same span-builder fed an event with no `tools`, to `pass` on the real one.

## 0.275.1

Widen the `@tangle-network/agent-eval` peer range to `>=0.188.0 <0.194.0`, admitting 0.191–0.193.x.
Runtime's own imports from `agent-eval` (MCP tool annotations, redaction core) are unchanged across that range; a scan of every `@tangle-network/agent-eval` import against 0.193.2 finds nothing missing.
`agent-knowledge` needs the matching bump (its own peer range capped at `<0.191.0` too) to actually install alongside; see its 17.1.6 release.

## 0.275.0

A declared check reads the run's state and may run containers, and the question panel reads the
run's own traces. Together these let a record judge a Terminal-Bench task in the run: the task is
done when its container holds the right files, and the task's own verifier runs in containers.

- **A check reads the run's state.** `declaredCheckDeliverable(check, placement, { state })` takes
  a `DeclaredCheckStateCapture`. Before each in-run read, on `submit_result` and at a turn end
  alike, Runtime makes an empty directory and the host writes the run's state into it. The check
  box receives those files at `_input/state/`, and `CHECK_STATE` names that directory. Runtime
  removes the directory after the read. A capture that throws gives no verdict: the read is a
  `CheckUnavailableError`, and no box is created. `readDeclaredCheck` takes `state`, a local
  directory, for a host that reads the check itself, such as a gold and null admission. A check
  without `state` reads exactly as before.
- **A check may run containers.** `DeclaredCheck.containers: true` creates the check box with its
  rootless container daemon (Sandbox starts it only with the managed agent runtime, so the box is
  created with `agent: true`; its receipt must still show no owner secret) and with a disk home
  sized by `resources.diskGB` rather than an in-memory one (`ephemeral: false`). The daemon's
  socket is `/run/user/<uid>/docker.sock`. `declaredCheckDigest` names `containers` only when it
  is set, so every digest recorded before this release still matches.
- **Breaking: the panel reads one trace store.** `ContinuationPanelInput.rootStreamPath` is removed.
  `traces` is an agent-eval `TraceAnalysisStore` Runtime builds at each continuation: the root
  stream as tool spans (each tool call with its result, and each run of the director's text and
  reasoning as `assistant_text` and `assistant_reasoning`), and every settled worker's tool trace,
  one trace per agent named by its node id. A panel could read the director's stream before, but
  no worker's trace, which only Runtime's blob store holds. With no span yet, the panel is not
  asked, and the continuation's `panel.unavailable` says why.

## 0.274.0

`buildLoopOtelSpans` and `buildLoopSpanNodes` take the run's redactor and apply it to every free-text loop node attribute (rationale, decision, error and output preview).
Their exported signatures changed, so this is a minor release.
Before it, `exportRunRecord` redacted a run's input, output and runtime events but exported loop-topology spans with raw model and customer text, including credentials.
A caller that builds loop spans itself should pass the same redactor it uses for `tangle.input` and `tangle.output`.

## 0.273.5

Runtime admits stable Sandbox 0.53.x through its peer range.
Sandbox 0.53 adds email lines (`lines.fromConnection` with `transport: "email"`) and reports how `instances.ensure` started a box; Runtime does not call those APIs itself.
The packed compatibility cohort adds its 0.53.0 row once npm serves that version.

## 0.273.0

One check decides "done", one resend rule sends a director back, and Runtime writes the one note
it hears (discovery docs/38-one-loop-and-continuation.md (since removed)). Measured before this release on 670
settled discovery-lab runs: the note Runtime wrote carried no line of the check's verdict, 1,565
of 1,596 re-entries followed a failed turn, 650 inputs chose seven different re-prompt counts,
and 389 of 650 lead directors could call `stop` and end the run with no check.

- **Breaking: `continuation` replaces `repromptOnUnmet` and `onUnmetContract`.** An external
  manager with a completion check must declare `continuation: { deadline, maxBarren, profile,
  failures, panel, bar }`; one without a check may not. There is no continuation count and no
  default. The loop ends when the check passes, when `report_blocked` shows a tool really failed,
  at the deadline, on the budget, after `maxBarren` turns in a row without progress, or on
  cancellation. Progress now includes a rise in the check's best composite.
  `defaultUnmetContractSteer`, `DEFAULT_MAX_BARREN_REPROMPTS`, `OnUnmetContract`,
  `DriverUnmetContractContext`, `DriverUnmetContractDecision`, `DriverRepromptPolicy`, and the
  `reprompts-exhausted` and `caller-stop` refusals are removed; a closed run refuses as `closed`.
- **Breaking: one way out.** A manager with a check is never served `stop`, and a profile that
  grants it one is refused before any compute. It ends through `submit_result` or
  `report_blocked`.
- **Breaking: a check returns a verdict.** `DeliverableSpec.check` may return a `CheckVerdict`
  (items, composite, threshold, `FAIL <item> <where>: <reason>` lines, review);
  `verdictFromJudgeScore` reads an agent-eval `JudgeScore` into one. `explainFailure` is removed:
  the verdict's lines replace it. `checkState` lets a check judge the run's state at a turn end
  with no submitted result, `feedback: 'pass-only'` keeps the lines hidden, and `sealed` states
  that the score comes from unseen cases. A `CheckUnavailableError` is not a verdict: the loop
  pauses as it does for an unavailable upstream.
- **The continuation note.** `composeContinuationNote` writes the verdict, the failures (at most
  40, the rest through the new `read_continuation` tool), the protected items, what changed, the
  question panel's admitted findings, the bar, the plan and the rules, then a play's appended
  section; `composeReentryTask` still writes the run's state around it. Every instruction word
  comes from the `ContinuationProfile`, which names the facts it may use.
  `admitContinuationPolicy` lets a record's preflight refuse a malformed policy before spend.
- **The question panel seam.** `continuation.runPanel` asks the profile's expanded questions over
  the run's traces under `panelUsd` caps. A finding reaches the note only when every citation
  resolves, it cites two distinct spans, and an independent verifier agreed; findings are added
  and marked resolved, never rewritten.
- **Declared checks.** `declaredCheckDeliverable(check, placement)` and
  `declaredCheckJudge(check, placement)` run a record's frozen evaluator program, named by the
  canonical digest of its files, in a fresh box on the check account. The program prints one
  `JudgeScore`; the in-run reads use its development cases, and the version judge adds its sealed
  cases, which no in-run read mounts. `runIsolatedCheck`'s box gains `egress` (strict, named
  domains only) and the check gains `env` (named secrets); both stay blocked and empty by default.
- **Breaking: one version loop.** `versions.judge` takes a `VersionJudge` (the declared check's, or
  any judge with a digest); the `registry.versionJudges` and `registry.nextVersions` name lookups
  and `PursuitVersionRegistry` are removed. `versions.next: 'review-of-best'` forks from the best
  version with its check's per-item verdict mounted at `inputs/review/version-<n>.md`, replaces
  the earlier review, uses `continuation.profile.review` for its words, and gives the next
  version's continuation note the best version's verdict as its bar. `VersionVerdict.check`
  carries that verdict.
- **Declared stop rule.** `stopRule` also accepts `{ plateau: { window, minDelta } }` as data.
- **Records.** Every check read is kept by the coordinator (`checkReads()`); each continuation
  writes `continuations/<n>/note.md`, `verdict.json` and `panel.jsonl` under the run directory;
  and `SupervisedResult.continuation.continuations` records every note's digest, profile,
  switches, panel dollars, and the check's verdict before and after it.

## 0.273.1

SQL run-context synthesis preserves the incumbent stores and file path from #1381 and the
fenced ownership/coordination context from #1391. Retained recovery now starts a journaled
worker with no admission using its original execution keys, while any existing admission
still requires its original validated intent. The six formerly expected-failure crash cases
are ordinary passing tests. The SQL fixtures refuse in-doubt replacement keys and assert one
original spawn and one done settlement per worker. A real SIGSTOP/SIGCONT test proves that
a stale owner cannot publish or release its live successor. The conformance command now exits
nonzero when its test report fails, while still writing the evidence.

## 0.272.0

Runtime redacts with agent-eval's redaction core (`@tangle-network/agent-eval/traces`) instead of three patterns of its own.
`defaultRedactor`, the candidate-evidence redaction in `src/candidate-execution/protected-redaction.ts`, and every payload an event sanitizer includes on an opt-in flag now go through it.
Token counts and model limits survive: on 40,704 real records the old `defaultRedactor` replaced 18,018 `input_tokens`, `output_tokens` and cache token counts each, and it let 3 of 7 raw credentials through; the core replaced no count and let no credential through.
Credentials are replaced whole with `[REDACTED:<detector>]` instead of `[redacted]`, and candidate evidence marks a protected value `[REDACTED:known-secret]` instead of `[redacted:candidate-access]`.
`defaultRedactorIdentityMaterial()` is now the core's name, profile and `REDACTION_VERSION`, so saved work keyed on it sees the change once.
The Eval peer window becomes `>=0.188.0 <0.191.0`, because the core first shipped in 0.188.0; Runtime develops against 0.190.1, which fixes a data-URI scan/decode bypass and several missed bare-credential shapes in the core. Needs `@tangle-network/agent-knowledge` 17.1.5, which admits Eval 0.190.x.

A Tangle box's harness-transcript capture now carries each harness subagent session its sidecar names.
opencode runs a `task` subagent in a child session, and a dedicated box's sidecar records only the parent, so a subagent's steps reached no record (#1264).
The Discovery fleet records of 2026-09-23 and 2026-09-24 show 57 such calls and observe none of them.
Before it lists the session files, the opencode capture reads each sidecar record's `providerSessionHome` and runs `opencode export` for every subagent session the record's messages name.
Each export lands under `.local/share/opencode/export`, where the capture reads it.
This covers a root's box (`rootHarnessTranscript`, above) and a dedicated child's box; a shared-box worker already exports its own subagents (0.271.0).
Each session the capture could not export is named in `skipped`: `subagent-export-failed`, or `subagent-export-over-bound` past 32 sessions or 120 s.
An export that did not run or stopped early is named once, as `subagent-export-did-not-run` or `subagent-export-incomplete`.
The sidecar's records now come first in the listing, so an export cannot push the agent's own record out of the 16 MiB budget.
Tested in a live Tangle box with its opencode 1.18.25 against a seeded store: the subagent's export was written and listed, and an unknown session was named `failed`.

The result now carries the root manager's harness session as `rootHarnessTranscript`, persisted like a child's receipt.
A nested manager's session rides its settle record (0.264.0), but the root has no settle record, so its session reached no record at all.
The Discovery fleet records of 2026-09-23 and 2026-09-24 hold 312 roots with a spawn journal, and none has a native-session receipt.
27 of the 57 harness subagent calls seen in those runs were made by roots.
The receipt is the same `HarnessTranscriptEvidence` a child settles with: `available` with its blob ref, or the reason the capture names.
A router-brained root runs no driver, so its result has no such field.
`result.json` from `supervisePursuit` carries it with the rest of the result.

The fenced SQL run context from the superseded #1373 branch is salvaged onto main: cross-machine
run ownership and a SQL coordination side-log, the two items this runtime's durability STATUS
listed as open after 0.270.0. `openSqlRunStore` is a fenced append-only log — hash-chained
records, publication and takeover as one compare-and-set on the run's head row, generation
fencing, lease liveness through a persisted progress counter (never host clocks), lost-ack
recovery on both claim and publish, and fenced release. `createFencedSqlRunContext` composes it
with the SQL journal, blobs, and coordination log into a run context that is read-only until a
lease is acquired; `supervise`/`runGraph` accept `runContext` and hold ownership for the whole
run, and grouped publication (`appendEvents`) advances the fenced head once per spawn and once
for the root's initialization records. Proven by two-host conformance: 19 lost-ack kill points
(the process dies between a SQLite commit and its acknowledgement, on either side of every
publication) resume on another host with an empty working directory — no replacement keys,
exactly-once provider effects — plus lease takeover and publish-contention tests (39 cases; 6
expected-fail cases document the never-dispatched recovery gap against current retained
machinery). Durability conformance totals: 158/158.


## 0.271.0

`createStdioToolServer` passes each tool's annotations (`readOnlyHint`, `idempotentHint`, and the rest) through `tools/list` (#1386).
It answers `ping` with an empty result instead of an unknown-method error.
It answers `initialize` with the client's requested protocol version when that version is 2025-11-25, 2025-06-18, 2025-03-26, or 2024-11-05.
`McpToolDescriptor` gains an optional `annotations` field, and `/mcp` exports `McpToolAnnotations` and `SUPPORTED_PROTOCOL_VERSIONS`; no existing caller must change.
The v0.270.0 tag never published, because #1386 merged before its publish run started; this release carries 0.267.0 through 0.270.0 as well.

Exported spans declare their kind (`openinference.span.kind`), so a reader no longer counts one
run's tokens three times. The run span `tangle.intelligence.run` carries the run's model and token
total and is now `AGENT`; loop and round spans are `CHAIN`; iteration spans, which carry the
iteration's token total, are `AGENT`; `gen_ai.client.inference` is `LLM`; tool call and result
spans are `TOOL`. Measured on a real run (the real `runAgentRounds` kernel, two workers, one real
router chat completion each, 46 provider-reported input tokens, exported through `withIntelligence`
to a loopback collector): agent-eval 0.187.0 read 138 input tokens before (3.00x) and 46 after
(1.00x). The contract classifier needs agent-trace-contract 1.1.0 to read the declaration on a
flattened OTLP row.

## 0.270.0

SQL-backed durable stores for supervised runs close the file-only gap this runtime's durability
conformance work recorded. `SqlSpawnJournal` and `SqlResultBlobStore` (`/kernel`, @experimental)
run the same begin/append/load contract as the file stores over the `SqlStatements` seam
`SqlConversationJournal` already takes — D1, postgres, sqlite, libSQL — with the same corruption
guards (begin precedes events by schema, the shared `SpawnEventIndex` refuses duplicate cursor
seqs and duplicate materialization receipts on append AND replay, insertion order is replay
order) and the same content-address law for blobs. `createSqlRunContext(db)` bundles them with
`resume: true`, and `supervise`/`runGraph` now accept an explicit `resume` option so
caller-supplied durable stores resume-first without a `runDir` (the file context keeps owning the
flag when both are set). Proven against a REAL sqlite file with real SIGKILLs: the conformance
suite's new SQL arm resumes a killed graph run from the database alone — same winner, committed
nodes never re-executed, one key per assignment, side effect exactly once. Draft status: the full
23-point sweep, a SQL coordination side-log, and machine-visible cross-run ownership are the
named follow-ups; single-writer by convention, like the file context.


## 0.269.1

A durable run whose cancellation observer cannot create its inotify watch degrades to poll-only
instead of dying. Creating `fs.watch` can fail for reasons that say nothing about the run — the
host's inotify instance budget is exhausted (measured on a shared agent box holding ~110 of the
128 default user instances; a neighboring process's usage was killing durable runs at startup
with EMFILE), or the kernel caps watches (ENOSPC). The observer already carried a 100 ms poll
loop; EMFILE/ENOSPC at watch creation now proceed on that loop alone (instant pickup becomes
≤100 ms), while any other creation error still fails loudly. Measured while here: a durable run
holds exactly one inotify instance regardless of how many directories it watches (libuv
multiplexes), so no further sharing was possible or needed.

Runtime now has one AgentProfile identity: `canonicalAgentProfileDigest`.
`improve()` computed a candidate's `profileDigest`, `lineage.baselineProfileDigest`, and its profile equality checks with the generic `canonicalCandidateDigest`, while supervise, preparation receipts, retained interactive runs, profile training, and VerticalBench used `canonicalAgentProfileDigest`.
Both functions give the same digest on every recorded profile: 31 distinct profiles across VerticalBench climbs, boards, and repository profiles, the 4 materialized candidates of the 2 completed climbs, and 13 recorded VerticalBench base digests. No recorded identity moves.
They differ on values that no recorded file holds: a profile with an optional field set to `undefined` makes `canonicalCandidateDigest` throw, and a schema-invalid profile (an unknown key or a wrong type) receives a `canonicalCandidateDigest` but fails `canonicalAgentProfileDigest`.
A schema-invalid profile now fails at identity time, and an inline retained-run profile records the same `requestedProfileDigest` as a retained interactive run.

## 0.269.0

A final settlement now closes every retained child's slot, including one whose release it could not confirm.
Under `retainedAtSettlement: 'release'`, a child whose provider delete was refused, whose teardown probe failed, or whose create timed out before naming an environment kept its slot open forever, so every reader counted it as never settled (#1301).
The Discovery fleet's records of 2026-09-23 and 2026-09-24 hold 338 such agents out of 1,620.
After the retry window, each such slot now closes with the settlement the driver received, under the seq it saw, marked `retainedExecution: 'release-unconfirmed'`.
Its `teardown-unconfirmed` record still names what a sweeper must delete.
`FleetYield.releaseUnconfirmed` counts these records beside `releasedUnrecovered`, and the spend gap is the committed floor, `unreported`, not the `never-settled` ceiling.
A run that declares `release` and is resumed anyway no longer recovers such a child: the declaration says no resume comes.

A retained release now reads the child's harness session before it destroys the box.
The failure path reads it when the child drops, and often the box is out of reach then: 105 of the 150 dispatched children whose slot never closed on the Discovery fleet of 2026-09-23/24 carry `enumeration-failed`.
When the release can reach the box, the record that closes the slot carries the session it read, so a transport that came back before settlement no longer costs the transcript.
Only a capture replaces the earlier receipt, and the `reconciled` floor keeps the one the driver saw.

`createOtelExporter` now accounts for every span, and a failed export is no longer silent. Before,
it POSTed each batch without reading the response and swallowed every error in an empty `catch`: a
401, a 503 or a dead collector lost the batch with no count and no message, so a missing trace read
like a run that emitted nothing. Concurrent batch POSTs had no limit, and a collector that never
answered held `flush()` and the exporter's shutdown forever (the old exporter hung past the 20 s test
timeout). The exporter now sends one batch at a time, bounds queued plus in-flight spans at
`maxQueueSize` (default 2048), abandons a POST after `timeoutMs` (default 10000), and counts spans a
non-2xx response, a network error, a timeout, an OTLP `partialSuccess.rejectedSpans` reply or a full
queue lost. `OtelExporter` gains `stats()` (`written`, `dropped`, `pending`, `lastError`), and
`flush()` rejects when spans were dropped since the previous flush, the rule the OpenInference file
exporter already followed. `IntelligenceClient.exportStats()` exposes the same counts, because the
client's `flush()` stays best-effort. A custom `OtelExporter` passed to `supervise()` must now
implement `stats()`.

A router-brained agent now keeps its conversation (#1377).
Before, a router-brained manager or leaf settled as `executor-exposes-no-transcript`, and each `agent.turn` event named only its tool calls.
A 316-agent tree on 2026-09-24 settled with 0 of 316 transcripts, and the 37 agents still running when its driver stopped left no record.
Each router-brained manager turn now carries `conversation` in its `agent.turn` event: the messages the turn added, then the reply.
A content longer than 256 KiB is cut there and marked with `contentCut` and its full `contentBytes`.
So `observer.jsonl` holds every manager conversation while the run is live.
Every router-brained manager and leaf also settles with an `available` harness transcript: `harness: 'router'`, one JSON message per line in `conversation-000.jsonl` and on, under the existing 2 MiB file and 16 MiB total bounds.
A leaf streams nothing; its conversation arrives when it settles.

## 0.268.0

A keyed spawn the process died with in flight no longer wedges. Two arms:

An `inline` worker (an executor that runs inside the coordinator process) provably died with that
process, so a resume now resolves its key `down` instead of `in-doubt`: a re-spawn under the SAME
key returns `resumed: "retried"` with the interruption named as the reason. Before, the key was
refused forever and a driver had to invent a replacement key; the side-effect site then saw two
keys for one logical commit. The predicate is the one the budget layer already used to charge no
uncertain reservation, so the two layers cannot disagree about what "proved dead" means. The
run-once contract is unchanged for executions that may outlive the process (sandbox, CLI bridge,
router): those stay `in-doubt` until recovered.

A run that owns its worker seam can now recover those: `supervise({ recoverExecutor })` and
`runGraph({ recoverExecutor })` accept an `ExecutorFactory` that reconstructs an interrupted
child's executor from the journal (previously only backend-derived recursive managers registered
one; a caller-owned `makeLeafAgent`/`makeWorkerAgent` had no recovery channel at all). The
resumed process prepares the recovery from the child's journaled admissions, the scope adopts the
child before the driver drives, and the executor re-attaches its session and continues.

Both arms are pinned by the kill-and-resume conformance suite's new matrices
(`conformance/durability/STATUS.md`): interrupted `inline` keys retry under their own key with no
manual escalation and one key per assignment, and mid-session kills of session-backed workers
recover and re-attach — every session step runs exactly once across processes, and the keyed side
effect commits exactly once.

## 0.267.0

`runGraph({ runDir })` now journals durably. Before, the graph unconditionally defaulted its
journal and blob store to in-memory instances and passed them into `supervise()`, whose own
`options.journal ?? createFileRunContext(runDir).journal` resolution then never built the file
stores: a "durable" graph run wrote no `spawn-journal.jsonl`, `resume: true` loaded an empty
in-memory tree, and a second process silently restarted the run from scratch while the run
reported success. The graph now defaults to the file stores at the same `runDir` layout
`createFileRunContext` owns (`spawn-journal.jsonl`, `blobs/`), so a graph killed mid-flight
resumes: committed keyed work returns `resumed: "completed"` and is never re-executed. Found by
the new kill-and-resume conformance suite, whose full matrix failed as "restarted from scratch"
before this fix and passes after it.
Durable kill-and-resume conformance is now a tracked capability
(`conformance/capabilities.json`: `durable-kill-and-resume`; verdict and evidence:
`conformance/durability/STATUS.md`, regenerable via `pnpm run conformance:durability`).
The suite SIGKILLs real child processes at every step boundary and mid-step instant of a
3-delegate graph run (file run context) and a 6-turn conversation (`FileConversationJournal` and
`SqlConversationJournal` over real sqlite), resumes in a fresh process, and asserts: completes
with the same final output, no step lost, no committed step repeated, the idempotency-keyed side
effect exactly once, and a resume-contract-clean journal (one root `spawned`, at most one root
`materialized`, distinct root binding attempt ids, unique cursor seqs — the 2026-08-11 autopsy
signature). The 2026-09-16 re-entry defect is asserted as a contract case: a fresh-environment
re-entry must carry the original task and the coordinator's run state (`composeReentryTask`,
#1356), not the unmet-items fragment alone.

A shared worker now also exports the session of each harness subagent it ran.
opencode runs a `task` subagent in a child session, and the parent's export does not hold it, so a subagent's steps reached no record (#1264).
The Lab fleet's records of 2026-09-23 and 2026-09-24 show 57 such calls and observe none of them.
After each turn, the worker exports every child session that its `task` parts name: by `state.metadata.sessionId`, by the result's `<task id="ses_…">` header, or by the `task_id:` in a failure.
Each export lands beside the worker's own, under `.local/share/opencode/export`, where the transcript capture reads it.
opencode refuses a nested subagent unless `subagent_depth` is raised above 1, so the parent's parts name every subagent session under the default.
A dedicated Tangle box still keeps only the parent's sidecar records.

## 0.266.0

Runtime admits stable Sandbox 0.52.x through its peer range and packed compatibility cohort.
Sandbox 0.52 adds voice on lines and a sandbox per line member; Runtime does not call those APIs itself.

One pursuit's own tree can now grow to hundreds of agents; four structural limits are removed.

A spawn past the worker bound waits in a queue instead of being refused.
`SuperviseOptions.workerSlots` replaces `maxLiveWorkers`.
It takes a number, or one `createWorkerSlots(n)` allocator that several runs in one process share.
A spawn past the bound keeps its budget slice and starts when a slot frees, as a node with status `queued`.
The queue releases the deepest waiting spawn first, then the oldest.
The bound counts working agents: a manager lends its slot to its first running child and takes it back when its last running child ends.
Nested waits therefore cannot deadlock, whatever the bound and depth.
`Scope.spawn` no longer returns `max-live-workers`, and `spawn_worker` reports `status`, `queued` and `freeSlots`.
`Scope.workerCapacity` reads `working`, `queued` and `freeSlots`.
`TreeView.inFlight` counts queued nodes.
`reservationPolicy` keeps only `ownerShare`; the per-depth reserved slots are gone, since lending replaces them.
`effectiveConcurrency` and `ConcurrencyCaps` are removed.

A spawn the budget cannot cover yet waits for it instead of being refused.
When the pool is short only by what the manager's running workers hold, the spawn is admitted as `queued` and starts once their settlements return enough.
It takes a worker slot only after its budget is granted, so it never holds a slot that the work it waits on needs.
Waiting spawns are granted in the order they asked.
A waiting spawn settles `down` with `budget-exhausted` when nothing left running could return enough, and a spawn that even every refund could not cover is still refused at once.
`BudgetPool.reserve` takes `{ wait, keep }` and returns `granted` for a waiting ticket, which rejects with `ReservationWaitRefused`.
A refusal's shortfalls carry `held`, what open reservations hold on the channel, and its text names the most one spawn can wait for.
The refusal no longer suggests `cancel_worker`, since a waiting spawn already counts what running workers hold.
Measured offline on a four-level audit with default slices (2026-09-24): every team lead's fourth checker was refused, and the tree stopped at 54 of 66 agents; with waiting it reached all 66.

Children inherit spawn rights.
A spawned profile that declares no Runtime coordination tool receives its manager's coordination grants, plus `submit_result`, so every child can lead a team of its own.
An author's explicit coordination entry stands, and a `false` entry keeps the child a leaf.
A child the run cannot drive as a manager stays a leaf: no driver for its harness, or no `router` for a harness-less profile.
Every child also stays a leaf in a run without a completion check.
`inheritSpawnRights: false` runs every profile exactly as written; `runGraph` always sets it.

Depth is bounded by the budget.
`DEFAULT_MAX_DEPTH` is 16 for both `supervise` and `createSupervisor`, which used 8 and 4.
Each level's slice comes out of the level above, so the pool ends a tree long before the ceiling.
With an `ownerShare`, a default child slice is a quarter of what the manager's children may reserve, so four default children fit beside the manager's own share.

Each manager carries a bounded account of its team to its lead.
A settlement of a child that led workers carries `subtree`: agents and depth below it, done and down counts, and at most `SUBTREE_RESULT_LIMIT` (8) of its own direct children's results, best first, each with its `outRef`.
The `settled` journal event, replay and the `agent.child` hook carry the same field.
`observe_agent({ outRef })` reads a result listed in a summary the manager received, and refuses any other digest.

A lead reads a manager by the work of its team.
A manager child reports no usage of its own until it settles, so its lead used to read it as idle, and as stalled after `stallAfterMs`, while its workers were busy.
Its progress now counts its own turns, takes the newest activity anywhere in its team as its activity, and carries `team`: agents, depth, working, queued, done and down below it.
A queued worker is never stalled: it waits for a slot, which no steer or cancel frees.
Measured before this change on a four-level audit (2026-09-24): leads cancelled working sub-leads as stalled at 47 and 206 seconds.

A lead takes back what a stalled worker holds.
The new `cancel_worker` verb (grant `agent_runtime_coordination_cancel_worker`) cancels one of the manager's own running or queued workers, and its unspent slice returns to the pool when it settles.
A `budget-exhausted` refusal names it.
Measured on factory-test-2 continue-top5 (2026-09-23): four workers that never ran held 16M of an 18M-token pool, while their director saw the stall and had no way to reclaim it.

## 0.265.0

A provider-backed leaf whose model provider refuses its turn for capacity now pauses and continues instead of settling `down`.
It keeps its environment, waits by the driver's pause rule (15 s, doubling to 5 min), and continues in the same environment and harness session.
The continuation tells the leaf to pick up where it stopped; it names neither the provider nor the refusal.
Each continuation is the leaf's next invocation: an `execution-input`, its own admissions, and its own result, the way an owner's later drive is journaled.
Each pause is a `paused` spawn event on the leaf, and each result carries the leaf's spend so far; a continuation counts no iteration.
Only the leaf's deadline, cancellation and budget end its pauses.
A process that stops during a continuation recovers that invocation in the same environment.
`ProviderExecutorOptions.unavailablePause` sets the pause, and `false` ends a leaf on the refused turn as before.
It applies to a retained provider execution under a Scope, the path a supervised leaf takes on a provider that declares `retainedControl`, and not with workspace retention.
The refusal codes and the pause rule moved to one module that the driver and the leaf both read; `UnavailablePausePolicy` is exported.
Measured 2026-09-24 on play anomaly-referee-v3d: 15 of 23 down children ended on `provider_quota_exhausted`, and in one lead lane five of five children had run 3 to 9 minutes and spent 117k to 856k input tokens first.

Many workers can now share one Sandbox box.
`sharedBoxPlacement({ client, box?, workersPerBox? })` runs each accepted worker as its own `opencode run` process in a pooled box, with its own working directory, HOME and materialized profile.
`createExecutor({ backend: 'provider', provider, shared })` sends a profile the pool accepts to it and keeps a dedicated environment from `provider` for every other profile; `sharedBoxRefusal` names why a profile needs its own box.
A manager never shares: its coordination credential is create-time box environment.
The workers of one box share the box's router key, and each worker of a supervised node names itself to the router: its opencode provider sends `x-tangle-client: agent-runtime-node/<nodeId>`, which the router stores as the usage row's `clientName`.
`tangle-admin router-spend --key <box key> --json` then returns one `by_client` row per worker, so a keeper prices a shared worker by its node id; a call without a node id stays charged to the box.
`SharedBoxPlacement.providerFor({ nodeId })` gives the provider for one worker, and `sharedWorkerClientName` and `ROUTER_CLIENT_HEADER` name the value and the header.
Measured 2026-09-24 with 64 workers in 8 boxes: the 8 box keys held 64 `by_client` rows, 8 per key, and no request without a client name; the router charged $0.073 in all, $0.0007 to $0.0018 per worker.
The router counted 13% more prompt tokens than the workers' own step receipts, so price a shared worker from its router row, not from its token receipts.
The pool fills a box before it creates the next, deletes a box when its last worker releases it, and reports boxes, workers and create latency through `stats()`; `close()` deletes what remains.
`workersPerBox` defaults to 8 because a Tangle box has a fixed 512-task pids limit and an opencode worker holds about 34 tasks; at the limit the box's sidecar restarts.
Sandbox calls that fail on platform key verification are repeated, and a launch whose answer was lost is adopted rather than started twice.
Measured 2026-09-24: 64 workers in 8 boxes, 64 of 64 answering from their own instructions and brief, each transcript carrying only its own worker's text, 41.5 s wall; 16 workers in dedicated boxes took 16 boxes and 92 s.
Sidecar sessions were not used for this, because 7 of 8 concurrent sessions in one box answered with another session's instructions.
A shared worker takes the leaf pause above inside its own turn: its refused `opencode run` ends, the worker waits by the same rule, and `opencode run --session <id>` continues the same session with the same continuation instruction in the same directory.
The turn stays one invocation, its result counts the session's runs as `sessionRuns`, and `SharedBoxPlacementOptions.unavailablePause: false` ends the turn on the refused run.
opencode reports a refused model with its HTTP status and a prose message: for a refused `deepseek/deepseek-v4.1-flash` on 2026-09-24 it retried for about 70 seconds, then printed `Inference temporarily unavailable` with `statusCode: 503` and exited 1.
A shared worker's failure text now carries that status as `(status code 503)` and the error line's message, so the refusal reader sees it.

opencode transcript capture now reads the sidecar's per-session records under `.opencode/sessions` and `.opencode/messages`, and a shared worker's `opencode export`.
Current opencode keeps its sessions in SQLite, so every opencode child used to settle `no-transcript`: 10 of 10 in two E1 metering runs.
For opencode in a dedicated Tangle box this ends the `no-transcript` receipts that 0.264.0 describes: 12 of 12 successful dedicated workers captured their transcript. Claude Code and Codex boxes still read `no-transcript` (#1360).

## 0.264.0

Runtime admits stable Sandbox 0.51.x through its peer range and packed compatibility cohort.
Sandbox 0.51.0 adds `sandbox.lines` for phone lines on a sandbox; Runtime does not call that API itself.

The router's `provider_key_invalid`, which it answers with 503 when its own provider credential is refused, pauses a driver too: an operator restores the credential, and the agent can only wait.
The caller's own key refused (401 `invalid_api_key`) stays terminal.
`DriverLoopRecord.unavailableMs` is every pause plus every refused drive that made no progress; 0.263.0 counted every refused drive's whole duration.
Both reached `main` after `v0.263.0` was tagged.

A nested manager (a child that runs its own children through the driver executor) now settles with its own `harnessTranscript` receipt.
`driveHarnessFromBackend` keeps the newest attempt's capture of the harness session store, and `DriveHarness`, the external supervisor agent, `driverChild` and the driver executor forward it as they already forward `traceSource` and `progress`.
`Agent` gains the optional `harnessTranscript()` hook.
Before, every nested manager settled `executor-exposes-no-transcript`: 545 of 545 settled managers in the Discovery fleet records of 2026-09-23/24.
A consumer that reads manager receipts now sees the capture's real status or reason.
In a Tangle box the capture still finds no session files, for managers and leaves alike, because the sidecar keeps the harness session under a private runtime home (#1360); those receipts read `no-transcript`.

## 0.263.0

A driver whose upstream refuses for capacity now pauses and re-enters instead of failing.
`classifyDriverFailure` has a third answer, `unavailable`, for HTTP 429, 503 and 529 and for upstream codes such as the router's `provider_quota_exhausted` and `provider_rate_limit`.
When a harness reports the router's refusal as text, the code is read from that text; text can only lengthen a retry, never end a run.
A pause consumes neither `driverRetry.maxAttempts` nor `maxConsecutiveFailures`, so only the deadline, the budget, cancellation and `enabled: false` end it.
It starts at `driverRetry.unavailablePauseMs` (default 15 s) and doubles to `maxUnavailablePauseMs` (default 5 min), restarting after a refused turn that still made progress.
The driver re-enters with the original task and the coordinator's run state, as after a failure; `DriverReentry` gains an `upstream-unavailable` arm, and the director is told only that its turn was interrupted.
Each pause is journaled as a `paused` spawn event on the manager node, with the signal, the refused attempt's duration and the pause, and `DriverAttemptRecord` carries `unavailableSignal`.
The settle record's `continuation` counts `unavailablePauses` and `unavailableMs` apart from `failureRetries`.
`upstreamUnavailableSignal` returns the code or status that classified an error.
Measured 2026-09-24 on play anomaly-referee-v3d: four of five lead lanes ended `driver-failed` after 12 to 13 attempts on `provider_quota_exhausted`, 101 to 118 minutes into an 8-hour deadline.

## 0.262.0

Runtime admits stable Sandbox 0.50.x through its peer range and packed compatibility cohort.
Sandbox 0.50.0 adds `client.instances` for isolated per-tenant sandboxes; Runtime does not call that API itself.

A re-entered external director is told the run from the coordinator, not only the unmet items.
The drive harness states what the next drive continues: a bridge reattaches the harness session, and a retained provider owner continues its environment while the provider still holds it.
Only a proven-continuous session receives the unmet items alone, plus what changed.
Every other re-entry, a failure retry included, receives the original task, the completion check's description, and the coordinator's run state: journal rows and the row last read, running and settled workers, events waiting in `await_event`, events delivered to a turn that did not finish, the last `submit_result` refusal, and whether the environment and its files carried over.
The failure text stays in the attempt records and never reaches the director.
`DriverReentry` now has a `driver-failure` arm, and `DriveHarness` receives `reentry.compose` to compose the task from what it proves.

Before a drive that continues a retained provider environment, Runtime asks the provider whether it still holds it.
An environment the provider no longer holds is journaled as an `environment-teardown` receipt with `destroyed: true` and a `lost:` detail, and the next drive starts a new invocation in a new environment.
The spawn journal accepts that new input over the unfinished one only after the loss receipt.
Before, every retry asked the provider to reconnect to the deleted sandbox and the run ended `driver-failed` (`autopsy-a-before-20260924a`).

Re-prompts end after `reprompt.maxBarren` (default 2) re-entered drives in a row complete without a delivery, whatever `repromptOnUnmet` allows, with `repromptRefusedBy: 'no-progress'`.
A completion alone no longer resets that count; a delivery does.
A progress `stopRule` that fired on the external arm now ends the re-prompts as well; before, the harness it had stopped was re-prompted.

`submit_result` and `stop` refuse with `error: 'open-work'` while a worker still runs, or while a settled result or finding waits in `await_event`, and name the open work.
`await_event` returns `eventSeq` and accepts `acknowledge`; an `acknowledgement` coordination record separates processing from delivery, and a completed turn or an accepted result acknowledges what it received.
`report_blocked` re-runs the named tool under the director's grants: a success returns the result and the run continues, and a second failure stops the run as blocked.
The settle record carries `continuation` for an external root: attempts, re-prompts, failure retries, environment replacements, the barren streak, why the loop ended, and how the director closed the run.
`EventBus` gains `pullRecord` and `queued`.

## 0.261.0

`supervisePursuit` accepts `versions`, which continues a pursuit across versions until its judge stops improving.
After each version settles, `versions.judge` scores it from outside its tree, and every verdict must carry the judge's pinned sha256.
Unless `versions.stop` ends the chain, the next version forks from the best version so far with the one change `versions.next` returns, at `<runDir>.v<n>` with run id `<runId>.v<n>`.
The stop rule requires all four caps: `patience` versions without improvement, `maxVersions`, `maxUsd` over the versions' settled `spentTotal.usd`, and `deadlineMs` from the first version's start; the chain never starts a version once a cap is reached, and the deadline aborts a running version.
`<runDir>.versions/versions.jsonl` records each version's parent, change, verdict, dollars and lineage, and the stop; a call on a stopped chain reads it back, and a call on an unfinished chain resumes it without re-running or re-judging a settled version.
`versions.run` places later versions outside this process; Runtime verifies each fork where the parent's records are before handing the version to it.
`versions.usd` measures a version's dollars for the cap, such as the provider's charge; without it the chain sums the settled `spentTotal.usd`.
`fork.acceptUncertain` forks a parent that settled with a node still in doubt, and the fork's root records those node ids as `forkParentUncertainNodes`; a version chain always sets it, because a deadline or a driver failure leaves such nodes and a version never replays its parent's children.
`judge` and `next` may name entries in `registry.versionJudges` and `registry.nextVersions`, so a recorded run input can carry the option as data.

## 0.260.0

`supervise` and `createSupervisor` accept an opt-in `reservationPolicy` with an owner inference share and descendant live-slot admission.
The policy keeps each child's full budget ceiling and journals its share, depth and fleet limit so a changed policy cannot silently resume an existing run.
Omitting it retains the prior admission behavior.

`supervisePursuit` accepts `fork`, which starts a run as a version of a settled run with one `AgentProfileDiff`.
The call passes the parent's profile, task and budget; Runtime checks them against the parent's journaled root and applies the change.
`fork.settleDigest` must equal the sha256 of the parent's `result.json`.
A parent with a node that has no terminal record, an unbegun owned tree, or an unconfirmed teardown is refused before the fork's journal exists.
The fork's root records `forkParentRunId`, `forkParentSettleDigest`, `forkProfileDiffId` and `lineageRootRunId` in `execution.correlation`, and `/durable` exports those names as `RUN_FORK_CORRELATION_KEYS`.
The fork's `runDir` must lie outside the parent's, and the parent's outside it; the parent directory is read and never written, and a refused fork writes nothing.
A fork carries the parent's recorded inputs only; it does not replay the parent's settled children or continue its native session.

`spawn_worker` accepts `successorOf`, the workerId of a settled worker that the new worker replaces.
Runtime refuses an id that the manager did not spawn (`successor-unknown`) and a worker that is still live (`successor-live`).
The executor seam receives the relation as `WorkerSpawnContext.successorOf`.
The spawn journal records it on the `spawned` event, and the `agent.spawn` hook payload carries it into `observer.jsonl`.
`projectPursuit` reports it as `PursuitNodeProjection.successorOf`, so a run's record shows which worker took over whose work.
Direct `Scope` callers pass it as `SpawnOpts.successorOf`.
Runtime mounts nothing for the successor; the manager puts what the successor needs into its task.

`SuperviseRegistry` has a fifth table, `profiles`: named AgentProfiles that every manager in a run may spawn with `spawn_worker({ profile: '<name>' })`.
A manager no longer has to retype a profile it already has; the runtime starts from the entry's exact bytes.
Unless `profileGuidance` or `authorizeSpawn` rewrites the profile, the journal records the entry's canonical digest for the child.
`supervise` reads the table once, before spend, and refuses an entry that fails the canonical schema, the allowed models, or the spawn path's own mount checks.
A credential written as a public MCP header value refuses the run before its first model call.
Without `authorizeSpawn` or a caller-owned worker seam, so does a remote MCP host outside the authored-profile policy or a profile axis the worker backend cannot carry.
An entry is exploratory unless it cites a `SealedExperiment` that verifies, has a treatment arm with the entry's digest, and a `PairedPromotionDecision` that promoted.
Omitting the table, or listing no names, leaves `spawn_worker` byte-identical, so the table is one run input that can be switched off.

Admit public Eval 0.187 while keeping the verified 0.185 and 0.186 peers.
Runtime develops against Eval 0.187, and the packed cohort installs each older admitted Eval minor from the registry.
Require Knowledge 17.1.3, whose strict consumer accepts Eval 0.187, without changing Bench's older shared catalog.

`runIsolatedCheck` accepts `box`, which runs the check in its own Sandbox box instead of Bubblewrap on the calling host.
The box belongs to the check's key, and `box.builderAccounts` names the Sandbox account of every key the judged run holds.
Any key of an account reaches every box of that account, so the checker refuses before it creates a box when the check key's account is in that list.
The box is created with `createIsolated` and blocked egress, and the checker refuses it unless its create receipt reports a new box with isolated owner context and no injected secrets.
The tree's regular files are delivered with their modes, and each digest the box computes on receipt must match the digest recorded before delivery.
The command runs with only `PATH`, `HOME`, and `LANG`, and the box is deleted afterwards.
A result from a box carries `box`: the box id, the check's account, the delivered `AgentCandidateWorkspaceManifestMaterial`, and its canonical digest.
The development Sandbox SDK moves from 0.41.0 to 0.47.0 inside the unchanged peer range; the box placement needs `createIsolated`, which Sandbox 0.46 introduced.

## 0.259.1

Admit Sandbox prereleases at base `0.49.0` through the Runtime peer range `>=0.36.4 <0.48.0 || ^0.49.0-0`.
This admits the public `0.49.0-l9.20260924035255.062dd6f` snapshot and stable `0.49.x`, but not `0.49.1` prereleases or Sandbox 0.48.
The packed cohort can install the exact prerelease archive as an extra row while retaining its stable Sandbox rows.

## 0.259.0

Admit Sandbox SDK 0.49 while retaining the verified older minors and excluding 0.48.
The Sandbox peer range is `>=0.36.4 <0.48.0 || ^0.49.0`.
The packed cohort installs Sandbox 0.49.0 from npm with strict peers, checks 374 public imports, and runs six proposal probes.
The registry archive matches the publisher candidate byte-for-byte: SHA-256 `772ebce96877ac7f2e3507e8bd4dfe5641414884a6b560f69e6f2bc8a5ee0d91`.
For unpublished candidates, the same gate accepts a supplied archive or packs a clean ADC checkout after building its workspace dependencies.

## 0.258.0

`supervise()` and `runGraph` accept `awaitTimeoutMs`, the longest one `await_event` of an in-process Router driver waits for a running worker.
Before, that driver always used the 15 s default, so each 15 s of a worker's run cost the driver one turn.
A graph whose workers run for hours needed a turn cap of several hundred and paid for each polling turn.
A harness-driven supervisor keeps the fence derived from its MCP request timeout, because a longer wait would outlive the client's request.
Omitting the option keeps the previous behavior.

## 0.257.0

Admit Eval 0.186 while retaining 0.185: the peer range is `>=0.185.0 <0.187.0`, and Runtime develops against 0.186.0.
Eval 0.186 adds `pairedPromotionPower` and `requiredPairsForPairedPromotion` (agent-eval#785); the Runtime uses neither, so only the window moves.
Require Knowledge 17.1.2, the first Knowledge release whose Eval peer admits 0.186.
The release cohort pins Eval 0.186.0, Knowledge 17.1.2 and Interface 2.12.0 to their exact sources.

## 0.256.0

Admit Eval 0.184 while retaining 0.183: the peer range is `>=0.183.0 <0.185.0`, and Runtime develops against 0.184.0.
Require Knowledge 17.1.1, the first Knowledge release whose Eval peer admits 0.184.
The release cohort pins Eval 0.184.0, Knowledge 17.1.1 and Interface 2.12.0 to their exact sources.
The Interface peer stays `^2.11.0`; development and the packed cohort now run Interface 2.12.0.
The packed cohort also runs Sandbox 0.47.0, which 0.255.0 admitted before npm served it.

An Eval window may now reach back to an earlier minor, but it must end at the development minor and admit the development pin.
The packed cohort gate installs each earlier floor from the registry beside the packed Runtime, Knowledge and Interface, then type-checks and runs the consumer against it.
Runtime APIs and execution code are unchanged.

## 0.255.0

Admit Sandbox SDK 0.47 while retaining the existing 0.36.4 floor.
The peer range is `>=0.36.4 <0.48.0`, and the compatibility matrix still checks 0.36.4, 0.43.0 and 0.46.0.
The matrix installs each version from the registry, so it names only published releases; 0.47.0 is admitted on evidence instead.
That evidence is its source diff against 0.46.0: 325 insertions and 0 deletions, adding a `delete-matching` module and additions to the client, index and type surfaces, so no API this runtime consumes changed.
Agent Bench carries the same catalog range; its benchmark behavior is unchanged.

A consumer that pins Sandbox 0.47.x can now install this runtime.

## 0.254.1

`runGraph` with `profileGuidance: 'profile-kb'` now composes guidance into every pinned node profile.
Before, pinning replaced the composed `{ name }` stub, so worker and analyst nodes ran without harness and model guidance.
The pre-flight gate and a product's `authorizeSpawn` see the composed node profile, which is what runs.

## 0.254.0

The join barrier now retries an unconfirmed child teardown with backoff until the executor confirms destruction or `teardownConfirmMs` passes (default 5 minutes).
A provider delete that failed once or answered late no longer leaves a settled or cancelled run's sandbox running.
Under `retainedAtSettlement: 'release'`, a refused retained release is released again in the same window.
A child still unconfirmed is named in `teardownUnconfirmed` and the `teardown-unconfirmed` journal event with `environments` (provider and environment id for a sweeper), `attempts`, and the last `detail`.
Environments held on purpose are named in `kept` instead, each with `keptFor`: `resume` for a retained execution a resume reconciles, `evidence` for a preserved workspace.
A sweeper deletes `environments` only.
Each node still unconfirmed when the window opens is journaled first as `teardown-pending`, and then as `teardown-confirmed` or `teardown-unconfirmed`, so a process that dies inside the window leaves the environment ids on record.
A destroy that fails is followed by a provider lookup, and `get` answering `null` confirms the environment gone, so a delete whose answer was lost no longer fails every later not-found retry.
Runtime sends an executor one teardown at a time: a retry awaits a request that is still running, including a settlement request that missed its acknowledgement window.
Executors report held environments through the new optional `Executor.heldEnvironments`, and mark an answer that cannot change with `permanent`, which ends its retries.
`runAgentic` and `runPersonified` accept and forward `teardownConfirmMs`.
`withWorkerSpawnRetry` and the completion-gate wrappers now forward `releaseRetained`, `teardownTimeoutMs`, and `heldEnvironments`, so a wrapped retained worker is released at settlement.

`supervise({ profileGuidance: 'profile-kb' })` composes standing guidance from `@tangle-network/agent-interface/profile-kb` into the root profile and into every profile a manager spawns.
Guidance is the harness's, then the model's, then the profile's own text, and it is composed before identity is fixed, so receipts bind the prompt that ran.
Omit the option to run profiles exactly as authored.
`CoordinationToolsOptions.composeSpawnProfile` is the underlying seam, applied after parsing and before continuity, pre-flight, authorization, and the journal.
The agent-interface floor moves to 2.11.0.

## 0.253.0

`supervisePursuit` now reads root steers from the same run directory used by the public `writeWorkerSteer` API.
The root acknowledges and consumes admitted corrections while pursuit records and cancellation stay at their existing paths.
Admit Sandbox SDK 0.46 while retaining the existing 0.36.4 floor.
The peer range is `>=0.36.4 <0.47.0`, and the compatibility matrix checks 0.36.4, 0.43.0, and 0.46.0.
The packed-consumer check qualifies the exact Sandbox archive before publication.
Agent Bench 0.13.8 carries the same catalog range; its benchmark behavior is unchanged.

## 0.252.1

Supervisor cleanup preserves a retained owner environment when its turn has no verified workspace receipt.
It records unconfirmed teardown instead of deleting the only executable source.
Cleanup still releases ordinary owner environments, and a retry after a transient destroy failure keeps the original run outcome in the retention context.

## 0.252.0

Provider executors can retain a portable executable workspace before managed environment deletion.
Runtime checks the persisted manifest and archive against the captured files, then returns the snapshot with the worker result.
If capture fails or times out, cleanup leaves the source environment alive and reports unconfirmed teardown.
An unsettled worker also keeps its source alive because no result exists to expose its captured workspace receipt.
The same check guards later retained-environment release and refuses reuse while an earlier source is still live.
Unsupported steerable sessions refuse this option before creating a worker.
The archive covers declared workspace files. Native in-memory session state requires separate retention and qualification.

## 0.251.0

`cancelRun` accepts an optional `operator` identity, carried on the cancel request and echoed on the acknowledged cancellation, so a run's audit trail names who cancelled it.

## 0.250.0

`DeliverableSpec.explainFailure` is an optional hook that explains a refused submission. A submission the coordination `submit` tool refuses now carries the explainer's specific reason, or a `diagnosticError` when the explainer itself throws, instead of only the generic refusal. Also carries a bridge-executor test flake fix.

## 0.249.1

Verify retry backoff through request-attempt timing on a controlled clock.
Shared timer re-arming no longer looks like an extra retry; runtime retry behavior is unchanged.

## 0.249.0

Require Eval `>=0.183.0 <0.184.0`, matching the tested development dependency.
Require Knowledge 17.1 and pin the release cohort to its exact source alongside Eval 0.183.

## 0.248.0

Runtime runs, persona conversations, and Intelligence share normalized usage accounting.
Incomplete receipts remain incomplete after numeric overrides, and estimates remain separate from billed spend.
Malformed Intelligence overrides preserve valid event measurements and mark incomplete token totals.
Both reporting entrypoints preserve completeness across updates, and unreported Intelligence spend remains unknown outside OFF.

`observe_agent` supports bounded JSON pages and generic `outputPath` field selection while preserving complete retained artifacts.
Successive pages share one encoding per manager instead of repeatedly loading and serializing the entire artifact.
Settlements include an `outputRead` call for retrieving their result.

Durable native root corrections remain pending during startup and retry gaps.
Custom harnesses can expose `deliverReady()` for asynchronous inbox initialization; existing atomic claims still prevent repeated delivery.

## 0.247.0

Durable steering now accepts the run root's exact ID through the existing `writeWorkerSteer` operation protocol. Router roots receive at turn boundaries; native roots use the active execution's inbox or report `unsupported`. Atomic claims prevent duplicate delivery after retry or interruption; late requests expire without delivery. No new control schema or MCP authority is introduced. `supervise` also forwards its existing `escalateQuestion` callback to root and nested managers instead of silently dropping it. Durable root answers and an application inbox implementation remain outside this change.

Settle labels now say what the supervisor can prove.

**Migration:** `Settled['infra']` on a `down` record is optional. `true` means the platform ended the child, `false` means the runtime knows the work itself failed (an ordinary thrown result), and absent means the executor's envelope reported a failure the runtime cannot attribute. Readers that switched on `infra === false` should treat an absent flag as unclassified. The no-winner reason union gains `no-result-selected`: the root ran to completion under budget, spawned children, and selected nothing while no child was down when it settled. `all-children-down` is now produced only by a tripped breaker or by every child being down before the root settled; one down child among delivered siblings rides `downCount` and no longer sets the reason.

The two executor-envelope settlement sites stamped `infra: false` unconditionally; on the 2026-09-20 fleet corpus (277 down children across 691 runs) the flag caught 1 of 78 platform losses, with "terminated", the key-verification brownout, provider quota, the event string bound, Bad Gateway and the execution time limit all recorded as failures of the work. `executorFailureInfra` answers `true` for the platform's own codes and lifecycle messages and `undefined` otherwise.

The provider stream loops held every `error` frame as the run's failure whatever the terminal frame said, and never showed the sandbox outcome tracker a terminal success at all; a transport error the harness recovered from settled the child `down` with the transient error as its reason and discarded its artifact (25 finished children on the same corpus). An `error` frame is now superseded by a terminal frame that explicitly reports success, in either order. A failed status or failed terminal frame is never superseded.

## 0.246.0

The shared certified-prompt source accepts `refresh({ force: true })` without duplicating its cache in product adapters. Concurrent compositions join a forced pull; failed pulls retain the existing last-known behavior. The first pull works with an epoch-zero clock, and explicit pull coordinates/transport are captured at construction. Construct a new source to change those options. Prompt delivery does not materialize tools or authorize profile activation.

Admit Sandbox SDK releases through 0.45 while retaining the existing 0.36.4 floor.
The registry compatibility matrix checks 0.36.4 and 0.43.0.
The packed-consumer check also accepts a Sandbox archive for verifying workspace SDK releases before publication.

## 0.244.0

**Migration:** `harness.train(...)` now requires its own `executionRef` for the trainer, serving adapter, and their dependencies. The evaluation identity bound to the harness is no longer substituted into the training receipt. The bound parent profile and validator are unchanged.

Profile optimization and authored/optimized profile promotion refuse final-task content digests already present in either measured profile's declared training receipts, including ancestors and trainer-visible validation data. Baseline exposure is refused before optimizer construction or analyst work; selected-candidate exposure is refused before final measurement. Unrelated task namespaces are not conflated. This checks known exact content digests; it does not certify undeclared or semantically duplicated data as fresh.

## 0.243.0

Training, optimization, and bound harnesses now share candidate-validator admission and invocation. **Migration:** validators must return `undefined` synchronously or throw. Promises and other return values are rejected instead of silently accepting an unchecked candidate; use a block body for side effects. Composed optimizer leaves obey the same rule, while original callbacks remain bound into execution identity.

`improve` and `createProfileImprovementHarness` accept their own frozen profile results directly. Retraining updates small-model, subagent, and mode references to the prior receipted checkpoint, preserving unrelated model choices. Serving evidence is snapshotted before asynchronous checkpoint revalidation.

Training's `timeoutMs` is optional and uses the existing chunked deadline timer when supplied; there is no implicit deadline or seven-day ceiling. Cancellation still stops admission and waiting, without claiming remote cleanup. The command trainer snapshots direct-call requests before asynchronous work, honors caller-selected output budgets, accepts empty pinned configuration files, and streams declared input hashes without a one-gigabyte ceiling. Checkpoints remain bounded and nonempty; dataset bounds, partition checks, receipt identity, and publication ordering are unchanged.

Command training and coding harnesses share one confirmed process-group teardown implementation, allowing graceful final writes before escalation. Existing coding-harness timing policy and import paths are preserved. No new dependency, executor, training algorithm, dataset exporter, scheduler, or deployment client is added.

## 0.242.0

`improve(profile, { mode: 'training', ... })` and the bound harness's `train` method now produce a checkpoint-backed candidate with an Interface training receipt. The command trainer pins its executable and inputs, supplies only an explicit public environment, and cancels its POSIX process group. Managed trainers and verified serving adapters use the same typed boundary; they own remote job cleanup.

The dataset envelope preserves existing Eval row payloads, inventories every exposed train/validation task, and refuses cross-partition reuse. Runtime verifies checkpoint bytes, artifact-addressed serving identity, and complete receipt ancestry. It reuses the existing cancellation and durable-file primitives: pre-dispatch cancellation starts no adapter, candidate validation cannot silently change checkpoint bytes, and the receipt is durable before profile publication. A late cancellation does not retract a committed profile; failure paths report uncertainty about external jobs.

Requires `@tangle-network/agent-interface` `^2.10.0`, including the exact packed cohort. Training constructs a candidate; evaluation and promotion remain with the existing held-out gates. No GPU scheduler, managed trainer implementation, or Router deployment adapter is added.

## 0.241.1

Coordination public-address signals now end when their listener closes or setup fails, as well as on manager cancellation. Hosted ingress adapters can retire a route before its local port is reused, without changing authentication, execution policy or agent capabilities.

## 0.241.0

**`exportEvalRuns` no longer invents an accepted count.** When Tangle Intelligence answered with a non-JSON body (a proxy error page, an empty 5xx), the exporter left the parsed acknowledgement empty and reported `accepted: events.length` on any 2xx, so a consumer asserting that its provenance landed could pass on an acknowledgement that never existed. The acknowledgement is now validated against the batch that was sent: `accepted` must be a bounded integer, every rejection must carry a unique in-range index and a nonempty reason, and `accepted + rejected.length` must account for every submitted event. An unreadable, malformed or incomplete acknowledgement throws with the HTTP status; a failed HTTP response that claims accepted events throws; partial acceptance resolves with `ok: false` and the validated rejections. A whitespace-only API key is refused like a missing one. blueprint-agent deletes its duplicate wire types and ingest client and imports this exporter.

## 0.240.0

**`observe_agent` names a finished-but-undrained worker instead of calling it running.** A child's executor finishes, its settlement waits in the manager's inbox, and `status` stays `running` until `await_event` drains it, because the settle transition happens at drain time. A manager polling `observe_agent` therefore could not tell "still working" from "finished, waiting for you to read it". Measured 2026-09-17 (discovery-lab `mech-interp-foundations-sandbox-a-20260917h`): two children finished 30 s after dispatch; the manager polled eleven times over 56 minutes, read `running` each time, stopped draining because the status said work was in flight, and recorded the opposite of the truth about its own experiment.

`NodeSnapshot` gains an optional `settlementPending: { kind: 'done' | 'down' }` — a minor bump because the exported shape changes, though no existing consumer must change: the field is absent everywhere it was absent before. Present only in that window, projected from the scope's already-resolved-but-undelivered state. `observe_agent` returns it with a `hint` naming `await_event` as the call that resolves it, and its description says so. Closes #1279.

## 0.239.0

**A manager inside a sandbox can hand a child a file by path.** `{ kind: 'inline', name, path }` under a spawn's `profile.resources` resolved only from a host directory, which a manager in a provider environment does not have; it was refused with "pass content, or a github resource". `content` puts the bytes back through the model's own output, and that is a transcription that does not survive size. Measured 2026-09-17 on discovery-lab `mech-interp-foundations-sandbox-a-20260917h`: a sandbox-rooted director emitted 24,008 characters of gzip+base64 across two spawns and got five wrong, destroying three of seven files including its instrument and both drivers. At that rate about 20 KB of mounts all arrive intact roughly 2% of the time, and gzip removes local detectability so one wrong character loses the whole file. Four consecutive runs in that lane lost their research children to this.

The coordination server cannot open a sandbox filesystem, but the provider that created the sandbox serves `read()` on its environment, and the scope already binds that provider. A by-path resource now resolves through a `SpawnResourceReader`: the host directory when the manager has one, else the manager's own environment, reconstructed by id through the bound provider with the same identity check the settlement cleanup uses. The environment id is read at spawn time from the active executor's materialization receipt, which every provider path publishes; the `environment` admission alone is written only on the retained path, and the production Tangle provider declares no `retainedControl`, so a reader over admissions alone would have refused every read on a real sandbox root while passing every retained-fixture test.

Both manager arms carry the fallback with the same precedence — a caller-supplied reader, else a host directory, else the scope's own environment — so a provider-backed root and every nested manager resolve identically. The environment reader refuses an absolute path and a `..` escape before asking the provider, enforces the same 4 MiB bound on what arrives, and names the environment in a refusal so a manager can tell which filesystem was consulted. The refusal text for a manager with no reader at all still contains "no workspace root", which downstream catalogs match on.

`CoordinationToolsOptions`, `DriverAgentOptions`, `SupervisorAgentDeps` and `serveCoordinationMcp` gain an optional `spawnResourceReader`; `environmentReader`, `hostDirectoryReader`, `SpawnResourceReader`, `SpawnResourceBytes` and `SpawnResourceRead` are exported from `./mcp`. No execution policy, limits, credential behavior or durable wire format changes.

## 0.238.0

File-backed journal reads stream a fixed file prefix instead of allocating the full history as one string.
Observer restart verifies its complete digest chain while retaining only the last record.
Root-stream receipts hash and count the same raw-byte prefix, including an uncommitted tail in the hash.
Spawn, coordination, conversation, corpus and discovery readers share the same committed-record parser.
Corrupt committed lines, truncated snapshots and non-parse failures remain explicit errors; torn final writes retain their existing semantics.
Public array-returning methods still retain their selected history, and individual records remain subject to Node limits.
No execution policy, limits, credential behavior or durable wire format changes.

**A refused environment create fails closed instead of retrying forever.** A provider SDK throws its own error classes, so a `create` the platform refused arrived at the driver's classifier as neither a `BackendTransportError` nor an `AgentEvalError` and took the foreign-accident default: retry. `classifyDriverFailure` now reads a plain HTTP status off any thrown `Error` and applies the split the transport branch already promises — 408, 429 and 5xx are the upstream having a bad moment, any other 4xx is a request that will fail identically forever.

Measured 2026-09-16 on discovery-lab: a Tangle Sandbox create refused `HTTP 400 {"code":"CONFIG_ERROR"}`, for a key whose budget was fully reserved by an existing box, retried 14-22 times per node. Eleven of twelve roots showed a durable admission intent and no other event for 25 minutes, with healthy coordination servers and no error anywhere for an operator to read.

Only a thrown `Error` is read: `status` is an ordinary field name on settlements and run-state records, and treating one as an HTTP refusal stops retries that have nothing to do with a rejected request.

**A root harness turn that ends with a failed outcome is retried.** A provider executor reports a failed turn as a result with `outcome: { success: false }`, not as a thrown error. The root drive therefore completed normally, `runDriverWithRetry` never saw a failure, and the retained owner journaled the failed result as its accepted turn. The drive now raises `HarnessTurnFailedError` after the turn's accounting, materialization, and environment handling finish exactly as a successful turn's do, and the retry loop classifies, records, backs off, and bounds it like a thrown failure.

A failure without a machine code is transient. A code the bridge never retries (`parse_error`, `not_configured`, `capability_denied`) is terminal, and a cancelled run stays terminal. The provider's `errorCode` now survives on `ExecutorResult.outcome` and the journaled `execution-result`, where it used to be dropped; the error text is never parsed. The retry runs a new invocation in the retained owner environment, the failed result and its spend stay in the journal, and a resumed run replays a committed failed owner result as the same failure instead of returning on it. With retries disabled or exhausted, such a run now settles `driver-failed` instead of finalizing after the failed turn, as a thrown root failure already did.

Measured 2026-09-17 on a Discovery director on tangle-sandbox with the opencode harness and `driverRetry: { maxAttempts: 30, maxConsecutiveFailures: 12 }`: a 53-minute turn ended `status code 524`, and another ended `Invalid API key` after a platform key expired mid-turn. In both runs the director never got a second turn; the run waited for its children and settled.

## 0.237.0

**A refused spawn says which budget channels ran short and by how much.** A `budget-exhausted` reservation now carries `shortfalls`: every channel that did not fit, each as `{ channel, requested, free }` (`ReservationShortfall`, exported). `scope.spawn` passes them through, and `spawn_worker` returns them with a reason a driver can act on, for example `the run pool refused this spawn: iterations has 58 free (this spawn asked for budget.maxIterations 100); budget.maxIterations at most 58 fits`.

Iterations can be requested at exactly `free`, because a driver's own turns charge none. Tokens and dollars cannot: the driver's next turn is metered from the same pool before its retry reaches admission, so the text says to ask for well under `free`. A channel closed by unmeasured spend (`closedByUnknownSpend`) says the run admits no further spawn at any budget.

Measured 2026-09-16 on a Discovery director placed on the Tangle sandbox: its first research child asked for 100 iterations against a 60-iteration pool, got "the run has no allocation left to give this worker", spent a throwaway 3-iteration probe worker to learn the pool still had room, and moved its research to local processes.

That same sentence was also the reply for every other refusal: `max-live-workers`, `depth-exceeded`, `duplicate-key`, `key-conflict`, `invalid-identity`, and `scope-aborted` were each reported as an empty pool. Each now names its own cause and a next step a driver can take. The `usd-unbudgeted`, `in-doubt`, and `scope-settled` texts are unchanged, and `usd-unbudgeted` still yields to an exhausted channel as before.

Resource validation (a child missing a root resource, a unit mismatch, an undeclared resource) now throws before any shortfall is computed, where before a short resource could return first. A consumer that compared a refusal with `toEqual({ ok: false, reason: 'budget-exhausted' })` now also receives `shortfalls`.

## 0.236.0

A root that ran to completion under budget, selected nothing, and **never spawned a child** now settles `no-winner` with reason `no-children-spawned`. It used to settle `all-children-down` with `downCount: 0`, which reads as a fleet failure to anyone who did not open the journal. Fifteen sandbox-placed directors settled that way in one week while the actual fault was that the root never recursed, and every reader went looking at the fleet.

`all-children-down` now asserts what its name says: at least one child was spawned and none delivered. A consumer that switched on the reason and treated the old value as "the fleet lost everything" should add the new arm; a consumer that only counted `no-winner` is unaffected.

## 0.235.1

`classifyRetainedPendingCause` recognises agent-provider-tangle's typed bound refusal
(`JsonBoundError`, `code: 'JSON_BOUND_VIOLATION'`, provider 1.5.0) and files it with the schema
violations: a rejected request at admission, a provider contract violation after. That closes
#1204's exhibit 6, which 0.235.0 could only leave on `'unobservable'` while the provider threw
a plain `Error`. Exhibit 3 (an event without a stable id) is delivered rather than thrown since
provider 1.4.0 and no longer reaches this path; the doc says so instead of calling it uncovered.

## 0.235.0

**A retained child's settlement says WHY it is pending, as a value (#1204).** One reason string —
`retained provider execution requires reconciliation before replacement` — covered two situations
that call for opposite operator responses: an execution whose status genuinely cannot be
determined, where refusing to replace it is correct and the operator must reconcile before
retrying or pay twice for one turn; and a provider that broke its contract, where nothing needs
reconciling and the right response is to fix or report the provider. Six exhibits in three days
wore the first name for the second fault, and the runtime itself made it worse: it minted one
`RetainedRunProviderContractError` class both when the provider answered wrongly and when a read
of the provider merely failed.

- `RetainedExecutionPendingError` now carries `pendingCause: RetainedPendingCause` —
  `'unobservable'` (the safety refusal), `'provider-contract'`, `'request-rejected'`,
  `'transport'`, `'nested-recovery'` — and its message names which one. The cause is classified
  from the typed error's STRUCTURE (class name, `code`, HTTP `status`, a Zod issue list, the
  members of an `AggregateError`), never from message text: the provider is not a dependency of
  this package and its messages are not a contract.
- Classification is **phase-aware**. A 4xx, a not-found, or a client deadline hit AFTER admission
  means the provider cannot resolve what it admitted — exhibit 4's situation — and stays
  `'unobservable'`; `'request-rejected'` is named only at admission. A schema failure after
  admission is the runtime refusing the provider's answer, `'provider-contract'`.
- A `RetainedRunProviderContractError` whose code says a READ failed
  (`RETAINED_RESULT_READ_FAILED`, `RETAINED_CONTROL_REF_READ_FAILED`, and the new
  `RETAINED_EVENT_STREAM_READ_FAILED`, split off `RETAINED_EVENT_STREAM_INVALID` so the
  runtime's own stream checks keep their verdict) is a wrapper: what it wraps decides. The live
  stream's event-binding check now mints `RETAINED_EVENT_BINDING_INVALID`, so an event bound to
  another run classifies as the contract violation it is. Every `driverExecutor` throw that is a
  nested-recovery failure says so instead of being inferred from whatever the driver threw.
- `retainedPendingCause` rides beside `retainedExecution` everywhere that field goes: `Settled`'s
  down arm, the `reconciled` and terminal journal records (through the one shared field spread,
  so the released record — written live or healed on resume — carries it forward), `NodeSnapshot`
  live and materialized, replay, both `agent.child` payloads, and `PursuitNodeProjection`. A
  reader never splits the population on the reason's wording.
- **Not covered, stated rather than faked:** #1204's exhibits 3 (`Tangle session event arrived
  without a stable id`) and 6 (`value exceeds its JSON bound`) are thrown by agent-provider-tangle
  as plain `Error`s with no code, so a structure-only classifier cannot name them; they land on
  `'unobservable'`, the safe side, until the provider types them. Where they arrive as an
  observation failure beside a failed result read, the read decides.
- The refusal behaviour is unchanged: every cause still settles the child `down`, `infra: true`,
  retained-pending, and counts in `fleetYield.releasedUnrecovered` once released. The cause says
  what to do next, not whether the fleet lost the child. Journals written before this release
  carry no cause; a reader treats absence as unknown, not as unobservable.

## 0.234.0

**A resume heals the 0.233.0 crash window.** The `reconciled` record now carries the settlement
the driver received (`reason`, `infra`, `trace`, `outRef`, `providerModel`, `harnessTranscript`),
the withheld overspend, the cancellation source when there was one, and `settledSeq` — the
cursor seq `next()` stamped on the delivery. It is written through the same field spread as the
terminal record, so the two cannot disagree.

- A spawned child with no terminal record whose `environment-teardown` receipts after its latest
  `reconciled` record all read `destroyed: true`, and which name the environment its last
  admission named, gets its released terminal record on the next resume (`healReleasedSlots`,
  before interrupted executors are prepared) from the release sweep's own builder, at
  `settledSeq` and the reconciled `at`: the bytes a completed sweep would have written.
  `fleetYield` counts it `down` (or `cancelled`, with its `source`) and `releasedUnrecovered`,
  `spendGaps` names it `unreported` rather than `never-settled`, replay yields it where the driver
  saw it, and the `agent.child` `:released` event is emitted on the resumed stream. It is never
  treated as interrupted, and no recovery is attempted against the destroyed environment.
- A `destroyed: false` receipt, an empty receipt set, a receipt journaled before the latest
  `reconciled` record, a receipt for an environment the journal never admitted, or a `reconciled`
  record written before `settledSeq` existed (0.230.0–0.233.1) leaves the slot open exactly as
  before. Nothing is invented for those journals.
- A resumed cursor now starts past every open node's `settledSeq`, so a resumed scope can never
  mint an open node's seq for another settlement; a journal that already closes that seq fails the
  resume with `RuntimeRunStateError` and writes nothing.
- The refund at the reconcile is unchanged. `terminalDownEvent`, `settledNodeEvidence` and the
  release payload move to `src/runtime/supervise/terminal-record.ts`, the one module both the live sweep and
  the resume heal import.

## 0.233.1

Support Sandbox 0.41 through the published peer range.
Sandbox cleanup accepts its stopped-and-billing-settled acknowledgement without waiting for physical storage reclamation.

## 0.233.0

**A released retained child now settles (#1247).** A child whose provider execution was RETAINED
— admitted durably, result read lost — settles `down` with its cursor slot open and its
reservation reconciled at the floor it had streamed (0.230.0, #1190), so that a later process
could resume the run and reconcile the paid execution. On the pursuit path no later process ever
comes: `supervisePursuit` writes a settle record that refuses re-entry and forces
`retainedAtSettlement: 'release'`, so every one of these children is released at root settlement
and none is ever recovered — by construction, not by accident. Measured 2026-09-15: on
`capability-per-parameter-cpp-glm-20260915c`, 0 of 35 reconciled children ever settled, and 185
of 223 lost sandbox children across 385 runs stopped at `reconciled`. Each one read as
`never-settled` to every journal reader and was charged its ceiling, while the pool had committed
the floor; Lab told them apart from ordinary downs by matching the reason string.

- The release sweep now writes the node's terminal record after the `environment-teardown`
  receipt, once the executor confirms teardown: the settlement the driver received (reason,
  `infra`, `trace`, `harnessTranscript`, `outRef`, `providerModel`), under the seq the driver
  saw, marked `retainedExecution: 'released'`. Its `spent` is the node's child-work component
  of the reconcile the pool committed — the streamed floor for a leaf, `accounting().reported`
  for a recursive executor — never the reservation. A cancelled retained child keeps the
  `cancelled` kind and its `source`. The overspend a retained reconcile returned, which the
  open-slot surfaces withhold, is carried on this record, because when the run releases the node
  the floor is its final charge. A refused release (`destroyed: false`, or an executor whose
  teardown will not confirm) writes nothing: the environment may still exist, so the slot stays
  open and the node stays in `teardownUnconfirmed`.
- `retainedExecution: 'pending' | 'released'` (new `RetainedExecutionState`) is stated on
  `Settled`'s down arm (`'pending'` at the reconcile, `'released'` on replay of a closed node),
  on the journal's `settled`/`cancelled` records (`'released'` only), on `NodeSnapshot` from
  both the live and the materialized tree, on the `agent.child` payload (a second event per
  released node, carrying `releasedAt`), and on `PursuitNodeProjection`. A reader never splits
  the population on `reason` text again. `PursuitStatus` stays three-valued.
- `SupervisedResult` gains `fleetYield` on every arm (new `FleetYield`): `spawned`, `done`,
  `down`, `cancelled`, `neverSettled`, `releasedUnrecovered`, counted by node id across the
  whole journal forest, with `spawned === done + down + cancelled + neverSettled` asserted.
  Always present; zeros are facts. It rides into `result.json`. `spendGaps` stays root-tree
  scoped, so the two disagree on a nested run by design. A no-winner's `downCount` is unchanged:
  the breaker skips released records, so a retained child is counted in `fleetYield.down` and
  never in `downCount` — as it never was.
- `spentTotal.tokensKnown`/`usdKnown` stay `false` on a run with a released child: its record
  carries the unknown-flagged floor, so the gap changes kind from `never-settled` (a ceiling) to
  `unreported` (a floor), not presence. The one exception is a ticket already reconciled at a
  measured terminal spend (a persistence failure after the artifact landed), whose released record
  is known. The pool half — the refund at the reconcile (#1190) — is unchanged.
- A crash between the receipt and the terminal record leaves an open slot beside a destroyed
  environment; the next process cannot self-heal it and this release does not try.

## 0.232.0

External directors can use `repromptOnUnmet: 'until-complete'` with a completion check and finite positive budget deadline.
Successful continuations reuse the retained conversation without consuming `driverRetry.maxAttempts`.
That limit now counts failed invocations; numeric continuation caps retain their separate meaning.
Completion, explicit stop, cancellation, deadlines, resources, and failure limits still stop the driver.
Provider failures remain visible when recording unknown cost also fails, and that accounting refusal remains terminal.

Local regressions exercise 12 turns in one retained environment, interrupted continuation recovery, and refused further dispatch under unknown cost.
These checks do not establish live multi-hour fleet reliability.
Related system issue: SYS-011 — outcome: mitigates — proof: retained-owner recovery and driver-retry regression tests.

A child that DROPS now keeps its transcript, the receipt that says so has moved to where an
unavailable trace cannot hide it, and the thing itself is finally called what it is.

**Renamed.** 0.229.0 shipped this as `NativeSession*`. "Native" answered a question nobody was
asking — native to what, as against what? — and the honest contrast is not native/non-native: it
is the HARNESS's own first-person session file (`.claude/projects/*/session.jsonl` and its Codex
/ OpenCode peers) against the SUPERVISOR's second-hand `trace` receipt of tool spans. So the
vocabulary is now `HarnessTranscript*` throughout: `HarnessTranscriptEvidence`,
`HarnessTranscriptArtifact`, `HarnessTranscriptFile`, `HARNESS_TRANSCRIPT_SCHEMA_VERSION`,
`captureHarnessTranscript`, and the field `harnessTranscript`. `src/runtime/harness-transcript.ts`
replaces src/runtime/native-session-evidence.ts (since removed). Nothing had time to depend on the old names.

0.229.0 captured a sandbox child's harness transcript just before the settled result was built,
which covers the settled path and is the right seam for it. A child that settles `down` has no
result artifact for the capture to ride in, so its transcript died at destroy exactly as before
— and these are the children an operator most wants to read, because they are the ones that
failed. Measured 2026-09-15 on three capability-per-parameter pursuits under 0.226.0/0.227.0: 45
children in one evening executed, reasoned, and settled `down` with nothing. One run lost 38 of
68 inside a ten-minute window (#1244).

- The capture now also runs in `providerAsExecutor`'s failure path, at the last point the
  environment is still live — the `finally` that destroys it runs after, so this is the only
  moment a dropped child's session files can be read at all.
- `Executor` gains an optional `harnessTranscript()`, read on settle and valid after `execute`
  resolves OR throws, exactly like the existing `metered()`. The scope carries the answer on
  every settlement arm, done and down alike.
- **Breaking:** `WorkerTraceEvidence.nativeSession` is removed. It was declared in 0.229.0,
  documented as a read path, and assigned by nothing — every settlement carried `undefined`
  there, including successful ones. It also could not have worked on the path that needed it:
  it sat inside the `status: 'available'` arm, and a child that drops has zero tool spans, so
  its trace is `unavailable` and the field had no home. The receipt is now `harnessTranscript` on
  the settlement itself, a SIBLING of `trace`, on `Settled` (both arms) and on the journal's
  `settled` record. `ProviderLeafOut.nativeSession` (0.229.0's inline carrier) is removed too; see below.
- Four absences are now told apart instead of collapsing into one silence, because an operator
  acts differently on each: `execution-never-started` (no environment was ever created — the
  `maxUsd` admission refusal of #1240), `capture-did-not-run` (a box existed and the abort path
  closed the stream before the capture could run), `executor-exposes-no-transcript` (a CLI
  or in-process child that has no transcript by construction), and the capture's own reasons
  (`unsupported-environment`, `enumeration-failed`, `no-transcript`, `unknown-harness`).
  None of them is ever an empty artifact that reads as coverage.

**The transcript is now its own blob, and the receipt is a pointer (#1248).** 0.229.0 inlined the
files as `content` strings inside the settled result, so every replay and resume of a child
re-read and re-parsed up to 16 MiB of transcript whether or not anyone wanted it, and a 132-child
fleet at the ceiling carried ~2.1 GiB inside its result blobs. Now the scope persists each capture
under its own content ref in the `ResultBlobStore` — the way the tool-span trace already is — and
the settlement carries `harnessTranscript: { status: 'available', transcriptRef, harness,
fileCount, totalBytes, skippedCount }`. Replay rehydrates a ref; the bytes are a disk number and
nobody pays for a transcript until they open it with the new `harnessTranscriptArtifact(evidence,
blobs)`. Consequences, all deliberate:

- `ProviderLeafOut.nativeSession` is gone: the executor reports the in-memory
  `HarnessTranscriptCapture` through its port and never touches storage, which restores the
  "no blob sink in any provider or destroy site" property 0.229.0 set out to keep.
- The per-child bounds stay 2 MiB / 16 MiB / 1000 files, now enforced exactly (after each read,
  so a child settles at or under 16 MiB instead of 16 MiB plus one file), and the module comment
  carries the fleet multiplication so the next person sizing a fleet finds it.
- `transcript-persistence-failed` names a capture that existed in memory and never reached disk,
  mirroring `trace-persistence-failed`.

Settlements recorded before this release carry no `harnessTranscript` on the record, which is not
the same fact as a recorded `unavailable`, and stays absent rather than defaulting.

## 0.231.1

Allow Sandbox 0.40.x beside Runtime without a consumer dependency override.
The supported range is now `>=0.36.4 <0.41.0`.
The existing package checks exercise the oldest supported release and the 0.40 release line.

## 0.231.0

Retained provider directors now reuse their environment and conversation across deliberate re-prompts.
Each new turn has a distinct execution identity; retries recover the original turn without creating replacement work.
The existing scope settlement policy releases the environment after all turns or preserves it for recovery.
Failed cleanup remains visible in the journal and final result.

Authenticated coordination now follows the live scope and its original deadline by default.
An explicit credential TTL still expires as requested.
Signed credentials reject noncanonical signature encodings, preserving revocation after key rotation.

Local regressions cover three consecutive turns, interruption during the second turn, cleanup isolation, and authenticated HTTP past three simulated hours.
These checks do not establish live multi-hour reliability.
Related system issue: SYS-011 — outcome: mitigates — proof: agent-runtime#1246 and retained owner recovery tests.

## 0.229.0

- A settlement can now say whether a sandbox child's own harness transcript survived
  teardown. Runtime reads the child's Claude Code / Codex / OpenCode session files out of
  the environment while it is still live and settles them with the result, so they reach a
  run record instead of being destroyed with the environment. Read them from
  `ProviderLeafOut.nativeSession` on the settled artifact. (This entry also named
  `WorkerTraceEvidence.nativeSession`; that field was declared and never written by any code
  path, and 0.232.0 removes it — see below.) The existing `trace` receipt is
  unchanged and still carries the supervisor's tool spans only, so `status: 'available'`
  there never meant the transcript survived; this is the field that says. An environment
  whose provider does not expose file reads reports a reason rather than an empty artifact,
  and settlements recorded before this release carry no `nativeSession` at all.

## 0.228.0

A bridge-placed root's retained stream now carries its reasoning and its tool outcomes. cli-bridge forwards `choices[0].delta.reasoning` and a `delta.tool_results` extension beside `tool_calls` (cli-bridge#227); `parseSseChatStream` decodes them into `BridgeStreamChunk.reasoning` and `BridgeStreamChunk.toolResults` (new exported `BridgeToolResult`), and the bridge executor surfaces them as `reasoning_delta` and `tool_result` progress, plus an activity note that carries the call's status beside the status-less note for the decision.

Measured before this release on two live Discovery directors on runtime 0.226.0: `root-stream.jsonl` held 0 reasoning and 0 tool-output bytes against 33k-41k reasoning and 99k-160k tool-output bytes in the harness's own store. A bridge older than the cli-bridge change sends neither field, and this runtime then behaves exactly as 0.226.0 did.

## 0.227.0

The Runtime cohort moves to agent-eval 0.182.0 and agent-knowledge 17.0.1. agent-eval 0.182.0 retires the legacy loops supervisor-run reader; the Runtime uses none of it and only its peer range changes: `@tangle-network/agent-eval` is now `>=0.182.0 <0.183.0` (was `>=0.181.0 <0.182.0`), and the workspace catalog admits `agent-knowledge ^17.0.1`, which peers on eval 0.182.

What a consumer does differently: install agent-eval 0.182.x beside this Runtime. A workspace still on agent-eval 0.181.x fails peer resolution against this release, and a workspace on this Runtime's predecessor fails against agent-knowledge 17.0.1, which is why every strict-peer install of a 0.226.x tarball has failed since 17.0.1 was published on 2026-09-15.

## 0.226.0

The root agent's provider stream is now retained. Every `progress` event the root's executor emits — `text_delta`, `reasoning_delta`, `tool_call`, `tool_result`, `interaction`, `child_task` — is appended as it arrives to `<runDir>/root-stream.jsonl`, one JSON line per event with `{seq, at, attempt, event}`. Lines are written synchronously before the next event is drained and fsynced at drive-attempt boundaries and on close, so a root that dies keeps every line already written. The reader tolerates a torn final line.

`SupervisedResult` gains `rootStream?: { ref, events }` on every arm, where `ref` is the sha256 of the file's bytes at close and `events` the line count. `DurableFailureRecord` gains the same field, computed from the bytes on disk, so `failure.json` references the partial stream when a run throws after the root has streamed. The winner's `outRef` keeps its meaning: it is still the selected child's artifact, and the two are asserted distinct.

Before this release the root's stream was drained for accounting and discarded (`driveHarnessFromBackend`), and a root that died left a failure record of a few hundred bytes. Measured on 2026-09-15: a run that lost 63 settled children at its join barrier retained none of its director's reasoning, while the harness's private store held 236,909 characters of it.

A consumer that reads `SupervisedResult` or `DurableFailureRecord` may now see `rootStream`; it is absent, never an empty receipt, for a root driven by a caller-supplied harness. `/durable` exports `ROOT_STREAM_FILE`, `readRootStream`, `readRootStreamReceipt`, `RootStreamReceipt` and `RootStreamRecord`.

Two limits, both recorded as their own issues. A bridge-placed root retains text and tool calls only, because the bridge's SSE decoder carries no reasoning delta (drewstone/cli-bridge#227). Nested managers below depth 0 do not yet get a stream file. `rootProviderModel` is unchanged and still reports `provider-model-missing` on every run-directory run (#1238).

## 0.225.6

A re-prompted scope owner in a new execution environment now binds instead of being refused.

The environment provider wrote the server-issued environment id into both `execution.id` and
`plan.environmentId`. 0.225.4 taught the mid-run guard to treat `execution.id` as per-attempt
routing, but the same id inside `plan` still moved `materializationPlanDigest`, so the re-prompted
attempt was refused as a changed materialization, every driver retry created another environment,
and the run settled `no-winner`. Named by 0.225.5's guard on mech-interp-foundations-pi-20260915i and
reproduced on an opencode root with the same placement, so this was placement, not harness.

The id is dropped from the plan. The admission events already record which environment served
each attempt, and `execution.id` carries it on the receipt.

tests/kernel/supervise-retained-owner-recovery.test.ts already drove this path and passed on every
version that had the defect, because it never asserted on the binding. It now does.

## 0.225.5

The mid-run materialization guard now names the fields that differ when it refuses an attempt.

The message used to list four candidate fields and identify none of them, and the rejected receipt
is not journalled, so a refusal could not be diagnosed from the record. Measured on two sandbox-placed
pi roots (mech-interp-foundations-pi-20260915g and -20260915h): ten rejected bindings, every one
recorded as `invalid-executor-report`, with a healthy environment and a healthy coordination server at
the time of each rejection. The message was the only evidence and it carried nothing.

`changedRunIdentityFields` replaces the boolean `onlyExecutionInstanceMoved` and returns the
differing field names in the receipt's own vocabulary, for example `backend, materializationPlanDigest`.
Behaviour is unchanged: an empty list accepts exactly as 0.225.4 did, so a re-prompted attempt in a new
execution instance still binds to the committed materialization.

## 0.225.4

A re-prompted scope owner may now run its next attempt in a new execution environment.

The mid-run guard compared whole materialization receipts, and a receipt names the execution
instance. Runtime itself asks the provider for a new environment when `repromptOnUnmet` re-enters an
unmet completion check, so the new environment id read as `scope owner materialization changed
mid-run`. The refusal surfaces as a transient `RetainedExecutionPendingError`, so every remaining
driver attempt hit the same wall and the run settled `no-winner` with `DriverAttemptsExhaustedError`.

Measured on a sandbox-placed pi root (mech-interp-foundations-pi-20260914e): its first turn completed
with 210,978 input and 80,379 output tokens in one sandbox, the reprompt carried a new task into a
second sandbox, and the journal holds one materialization and two bindings, the second `unknown` with
reason `invalid-executor-report`, which is the rejection.

The guard now compares everything a live run must hold fixed — authored and effective profile,
materialization plan, platform attachments, runtime, backend, model, materializer, and the execution
kind — and treats only the instance as per-attempt routing. When that is the sole difference, the
attempt binds to the committed materialization, which keeps one materialization per node in the
journal; the admission events already name the environment each attempt used. Any other difference
still throws exactly as before.

## 0.225.1

Provider-backed execution now preserves explicit Router/provider billing receipts through the
Sandbox adapter. Untagged provider costs remain explicitly uncaptured instead of being promoted to
measured spend.

## 0.225.0

A scope now refuses new children once its root has settled, and `SpawnRejection` carries a new `scope-settled` reason for that refusal.

Before this release the only admission gate on `scope.spawn` was the abort signal. A driver's `act` returning does not stop everything that holds its scope: a supervisor tool whose handler outran its response fence keeps running detached with the coordination verbs bound, and a verb call reaches `spawn` in-process, which closing the coordination MCP listener does not prevent. When `childSettleGraceMs` is null and the run has no deadline the cascade is never aborted either, so the scope stayed open through the whole join barrier.

Measured 2026-09-14 in a research run: a child was admitted 309 ms after the barrier had drained and released environments. It held a legitimate reservation, so `assertNoOpenTickets` read it as a conserved-pool leak and threw, discarding 63 settled children. The child then built a sandbox, ran 12.4 s of provider work, and journaled its settlement 19 s after the run had written `failure.json`, into a run that no longer existed and after the barrier that would have released its environment.

A consumer that inspects `SpawnRejection` must handle `scope-settled` alongside `scope-aborted`. They are deliberately distinct: `scope-aborted` means something cancelled the run, while `scope-settled` means the run finished normally and its output is already fixed. Nothing admitted after that point could be joined, released, or selected over.

`assertNoOpenTickets` is unchanged. With admission sealed, a ticket still open at the barrier is once again unambiguously a leak, which is what that assertion exists to catch.

## 0.223.0

A child that returns a finished result after spending more than its reservation now settles `done` with its output stored and `outRef` set.
Before this release, `BudgetPool.reconcile` committed the true spend and then threw, and `Scope` settled that child `down` with `infra: true` and no `outRef`.
The pool's accounting is unchanged: it still charges the true spend, its free balance goes negative, and later reservations are refused from that balance.

The overspend is recorded as `budgetViolation: { overspent: [{ channel, reserved, spent }] }`.
`channel` is `tokens` (in charged tokens), `iterations`, `usd`, or `resource:<name>`, and each overspent channel has one entry.
The field is on the `Settled` value from `scope.next()`, the `settled` or `cancelled` journal record, the `agent.child` hook payload, `NodeSnapshot` in live and materialized tree views, replayed settlements, and `PursuitNodeProjection`.
A driver sees it on the `await_event` settlement and in `CoordinationTools.settled()`, and its roster and resume brief name each overspent channel.
It is present on `down` settlements too, when a crashed, failed, or cancelled child had already overspent.
A saved retained result that overspent recovers as `done` with the same field.
A retained child still awaiting recovery carries no field, because it has no terminal record yet.

Three results follow from the new outcome.
A crashed child that overspent now settles with `infra` decided by its own error; the overspend no longer makes it `infra: true`.
A keyed child that completed with an overspend resolves as `completed`, so a later spawn under its key returns the result instead of retrying.
The supervisor's down-rate breaker no longer counts a completed overspent child as a failure.

`BudgetPool.reconcile` now returns `BudgetViolation | undefined` instead of `void`.
It returns the overspend instead of throwing it, and it still throws after settling when spend cannot be verified.
The unverifiable cases are unknown dollar cost under a dollar cap and unknown or overflowing usage of an enforced resource.
In those cases the child still settles `down` with `infra: true`, and the error names that fault even when tokens also overspent.
The thrown `BudgetReconcileFault` carries any measured overspend as `budgetViolation`, and the `down` settlement records it.
A reservation that settles within its own resource allocation after another reservation overdrew the root no longer throws `exceeded root limit`.
`BudgetPool.observe` still refuses a root overdraw.

The runtime does not abort a streaming child when its running usage crosses the reservation.
Executors report usage after the model call it measures, and the Tangle sandbox executor reports it only in its terminal receipt.
An abort at that point would discard completed work without saving spend.

Measured 2026-09-12 in discovery-lab runs (agent-runtime#1206): children reserved at 800,000 and 70,000 tokens finished at 1,918,127 and 592,620 tokens.
Both were settled `down` at reconcile with their output dropped.
A literature-graph review child finished at 1,115,291 tokens against 800,000, and the graph failed closed without its charter.

## 0.222.0

Wildcard-bound coordination listeners accept the actual socket address used by an HTTP proxy.
They still reject arbitrary hostnames, wrong ports, disallowed origins, and invalid bearer credentials.
The address check remains closed until the public endpoint is initialized.

Provider executors preserve prompt-cache classes through live usage, child settlement, and root accounting.
Later cumulative receipts can classify input reported earlier without counting those tokens again.
Missing cache counters remain absent, and reported zeroes remain zero.
Invalid cache partitions receive no token credit.

`UsageEvent` token records now accept `mode: 'cumulative'` for the entire executor token total.
Provider executors emit this mode; records without it remain additive.
Direct event consumers must honor the mode or use `spendFromUsageEvents`.
`SandboxUsageLedger.tokenUsage()` exposes the accumulated token snapshot, including late cache classifications.
Root accounting retains independent snapshots between iteration batches, so later additive receipts cannot mutate the already-metered baseline.
Failed public turn streams also retain cumulative totals without double counting.

Retained recovery does not refund historical input already metered without cache classes.
That accounting remains explicitly incomplete when replay later supplies a classification.
Sandbox's platform model binding is not promoted into upstream served-model evidence.

## 0.221.0

`ProviderLeafOut.events`, the archive a provider-executed turn settles on, no longer keeps superseded part updates.
A harness streams a text or reasoning part cumulatively: every `message.part.updated` frame restates the part's whole text so far.
When a later frame of the same part extends a frame's text, the earlier frame is left out, so the archive holds each such part once, at its latest frame.
Kept events stay verbatim and in streamed order; tool part frames, frames that do not extend the part's text, and every other event are kept.
`ProviderLeafOut.supersededPartUpdates` counts the frames left out and is absent when there were none.

A validator or other archive reader must take a part's text from `part.text`.
A kept frame's `delta` is only that frame's increment, so concatenating archived deltas no longer reconstructs the text.
An archive that had superseded frames now has a different content address.
The settled `content`, the metered usage, and the live progress events are unchanged.

Measured 2026-09-13 (agent-runtime#1211): one pi reasoning part streamed 27,144 frames, and keeping every frame exhausted a 4 GB supervisor heap while settlement hashed the archive.
A local reproduction of that stream through `createScope` and `providerAsExecutor` raised the post-GC heap from 75 MB to 904 MB and aborted at settlement under a 1,536 MB heap cap.
With this change the heap stayed between 63 MB and 71 MB, and the turn settled with its content and usage.

## 0.220.0

A manager's `spawn_worker` call can name an inline resource by path: `{ kind: 'inline', name, path }`
anywhere under `profile.resources`, with `path` relative to the manager's workspace.
The coordination server reads the file, substitutes it as `content` before the canonical profile
schema validates the spawn, and returns `resourcesFromPath: [{ at, path, byteLength, sha256 }]` so
the manager can check the bytes against its own file.
Nothing downstream changes: the journal, the provider, and the child see an ordinary inline resource.

Before this, the bytes went through the model's own output.
Measured 2026-09-12: a 29,144-character base64 payload reached three children as 15,928 characters
with 11 substitutions, a fourth received the placeholder the manager meant to replace, and seven
blind-check attempts across two runs delivered no data.

A path is refused before any reservation, as `invalid-profile` naming the resource and the reason,
when it is absolute, leaves the workspace root (directly or through a symlink), is not a regular
file, exceeds 4 MiB, or is not UTF-8.
The root is `SupervisorAgentDeps.spawnResourceRoot` / `CoordinationToolsOptions.spawnResourceRoot`;
`supervise` sets it for a loopback bridge driver from that driver's `cwd` and leaves it unset for
every other backend, where a resource by path is refused with the reason.

## 0.219.0

Coordination public address resolvers can now return a promise and receive the manager's cancellation signal.
Runtime waits for the reachable endpoint before dispatch, denies requests during setup, and closes the listener when resolution fails or is cancelled.
Recursive managers can expose independently allocated ports through their provider's existing network API.

## 0.218.2

A run that no later process will resume now releases the provider environments its retained
children still hold, instead of leaving them running for nobody.
A child whose provider execution fails unreconciled (`RetainedExecutionPendingError`) settles with
its cursor slot open and its environment alive on purpose: a resumed run reconciles the paid turn
inside it.
Nothing revisited those children when the ROOT settled, and a run whose settle record refuses
re-entry is never resumed, so the environments could neither be recovered nor released.
Measured 2026-09-11 on the Tangle Sandbox fleet: 18 of 23 running sandboxes belonged to four
Discovery Lab runs that had settled `no-winner` 19 to 37 hours earlier, holding 18 of 60 customer
slots, and later runs of the same lane were refused with `No available hosts with capacity`.

Whether a later process resumes a run is the caller's knowledge, not the outcome's, so it is
declared: `SupervisorOpts.retainedAtSettlement` / `SuperviseOptions.retainedAtSettlement` is
`'release'` or `'keep'`.
The default is `'keep'` for a durable run (`resume: true`, or `supervise({ runDir })`, which
re-running resumes) and `'release'` for a run nothing can resume.
`supervisePursuit` always releases and refuses `'keep'`, because the settle record it writes
refuses re-entry.
A process crash never reaches settlement, so it releases nothing under either value, and a
resumable interruption still recovers its retained children.

Each release is journaled as an `environment-teardown` record naming the provider's own environment
id, the id a fleet listing shows: `{ destroyed: true }` when the provider released it, or
`destroyed: false` with the reason when it did not, in which case the node stays named in
`result.teardownUnconfirmed`.
A consumer that enumerates `SpawnEvent` kinds should expect the new kind; replay, tree views, and
cost readers skip it.
An executor that holds a retained execution implements the new optional `Executor.releaseRetained`
to answer the sweep; every other executor is untouched, and no executor's `teardown` is retried.

`sandboxClientAsProvider` now sends `idleTimeoutSeconds` on every Sandbox create it makes — mapped,
`mapCreateInput`-mapped, or a fork — unless those create options already name one.
Runtime sent none, and Sandbox substitutes none, so the platform's global setting was the only
bound on an environment whose owning process died.
The default is `DEFAULT_SANDBOX_IDLE_TIMEOUT_SECONDS` (1,800 seconds), which restates the
documented platform default so an operator's longer setting cannot loosen it; pass
`idleTimeoutSeconds` to the adapter, or `providerOptions.sandboxCreateOptions`, to choose another.
This is a backstop for a dead process, not the fix: it reaches only environments created through
this adapter, and the SDK says a create/delete-only driver skips suspension entirely.
## 0.218.1

A method-supplied supervisor tool served over the coordination MCP is now single-flight within one manager, and it answers within a fence instead of failing on the transport deadline.
A call joins an existing invocation when its tool name and its RFC 8785 canonical arguments match a run that has not yet returned its outcome, so the handler runs once.
A call whose handler is still running at the fence returns `{ pending: true, tool, elapsedMs, instruction }` instead of an error.
The next identical call keeps waiting, then returns the result or throws the handler's error once the handler settles.
An invocation's identity ends when a call returns its outcome, so a later identical call is a fresh run.
A tool that reads live state, such as code mode's `execute` or `knowledge_search`, therefore still answers repeated identical arguments with a current result.

The defect this closes: the coordination HTTP server answers 504 at `requestTimeoutMs`, 30 s by default, while a method tool that spawns and joins its own children runs for far longer.
In run mech-interp-foundations-glm2-20260911d the director's `literature_sourcing` call failed after 30.0 s while its handler kept spawning children.
The director retried with the same arguments in another key order, and the whole literature graph ran a second time: the three enumerate children twice, then two extract waves with three of four papers duplicated.

Both coordination response fences now derive from `requestTimeoutMs`: half of it, capped at `DEFAULT_AWAIT_EVENT_TIMEOUT_MS`.
The default 30 s request timeout leaves both at 15 s, as before.
A configured request timeout below 30 s previously left `await_event` blocking for 15 s against a shorter deadline, so every call erred; it now returns its pending snapshot under the shorter fence.
An action that outlives its request, such as a fenced tool that returned pending, stays charged against `maxConcurrentRequests` until it settles, exactly as a timed-out action already did.

## 0.217.2

Retained provider children now reconcile their exact terminal result after event observation fails.
Completed work settles without another dispatch, while provider failures remain failed and unavailable or incorrectly bound results remain unresolved.
Recovered output records incomplete event observation and its error.
Received events with invalid execution identities still refuse settlement.
The supported Sandbox range now includes 0.39, which carries runtime MCP attachments for remote provider managers.

## 0.217.0

A retained child's failure now charges the reported ledger what the conserved pool charged: the
spend its executor had observed, never its reservation ceiling.
0.214.0 reconciled the pool at the observed spend, but the journal carried no record of that
reconcile, and a retained-pending node keeps its cursor slot open for recovery so it carries no
`settled` record either.
Every journal reader therefore still charged the declared ceiling for that node:
`spentBreakdown.childWork`, `spentTotal`, the tree view, and the pool a resumed run restores.
Measured 2026-09-11 with a 4,000-token ceiling, the reported child work for a child that metered
10 tokens was 4,000.

The floor is now journaled as a `reconciled` event in the settlement's place.
It lives outside the cursor namespace, so the slot stays open; a later `settled` or `cancelled`
record for the same node supersedes it, and the latest `reconciled` record for an open node is its
whole charge.
A consumer that enumerates `SpawnEvent` kinds should expect the new kind.

The floor a leaf is charged at is the running total the pool metered off its usage stream.
No production leaf implements `Executor.metered`, so the 0.214.0 fallback to that method alone
still charged the ceiling for exactly the streaming children the measurement above counted.
Every channel of the floor stays marked unknown, because the remote execution may still be
consuming what it was handed off to.

A raw `cli` leaf whose child exits, or closes its stdin, before reading the task now settles on
the child's exit code.
The write of the task raised EPIPE as a stream error with no listener, which was an uncaught
exception in the supervising process; it is absorbed now, and any other delivery error fails the
leaf.

## 0.216.0

A provider-stated dollar with no billing receipt behind it is priced once, not twice.
The cost path priced every call a catalog could price and then added the provider's own stated
total, so a run whose provider reported dollars AND whose calls were catalogue-priced counted the
same work on both channels.
Only the calls no receipt covers are priced now, so `usd - usdEstimated` remains what a provider is
known to have billed.
A consumer reading `usdEstimated` on a run with partial receipts should expect a smaller figure.

The durable settle record now retains a leaked reservation, so a run that hit the conserved-pool
invariant is diagnosable from its own record rather than only from the exception.
`runDirectoryHolderIsLive` is documented as advisory: it answers about the instant it was asked.

## 0.215.0

A lost bridge run now waits before replaying, instead of burning every reconnect attempt back to
back.
The pause starts at 200 ms and doubles per attempt to a 2 s ceiling, and it ends immediately when
the turn aborts.
Without it the default four attempts finished inside a millisecond, so a loopback bridge that
restarts in about a second was never reconnected to: `bridge-run-disconnected ECONNREFUSED` is the
largest remaining child-failure cause in one Lab's archive at 18 events across 11 runs.
Waiting is safe because the replay contract that makes a reconnect correct — `afterEventId` and the
replay-gap check — is unchanged.
A consumer that measured worst-case reconnect latency should expect up to about 1.5 s more across
four attempts.

## 0.214.0

A terminally-settled child now releases its `max-live-workers` slot even when its teardown could
not be proven destroyed.
The release was gated on confirmed cleanup, which a retained provider execution can never give while
reconciliation is pending, so such a child held a slot for the life of the process: measured across
14 pursuits, 127 of 177 children, with refusals reporting 16 live workers while one was running.
The unconfirmed-cleanup fact is unchanged and still reaches `scope.workerCapacity.unconfirmed`, the
`teardown-unconfirmed` journal event, and `result.teardownUnconfirmed`; a consumer that wanted
back-pressure against unreclaimed environments must now count them itself rather than read it off the
live-worker refusal.

A retained-execution failure also reconciles its budget at what the executor metered rather than at
its reservation ceiling, so the conserved pool refunds the difference.
Passing the ceiling as spend refunded nothing, and a run could reach `budget-exhausted` having
metered a fraction of it: three runs charged 200%, 175% and 113% of their whole root budget for
children that returned no result.
The reported `spentBreakdown.childWork` total is a separate ledger and still carries the ceiling;
that half is not fixed here.

Such a child now also attempts teardown, so a receipt exists where previously there was none.


## 0.213.0

A `down` settlement's `reason` now carries the thrown error's `cause` chain, appended as
`: caused by <name>: <message>`, up to four levels deep.
An error class with one fixed message and the real failure on `cause` previously reduced every
distinct failure to the same line: across 16 pursuits on 2026-09-11, 143 of 199 children settled as
`retained provider execution requires reconciliation before replacement` and the run record held
nothing that separated them.
The walk is bounded, so a long or cyclic chain cannot turn one settle reason into a dump.
A consumer that matches a settle `reason` by equality should match by prefix or substring instead;
a reason with no `cause` behind it is unchanged.

## 0.212.0

The bridge model-route probe (`GET /v1/capabilities?model=…`, run before every spawn and every
driver turn) has its own budget, `BRIDGE_ROUTE_PROBE_TIMEOUT_MS` (30 s), instead of the 2 s
run-state read ceiling it borrowed.
On a loaded host a live bridge answered that probe in 12-15 s while serving completions, so every
probe refused and a run ended as `no-progress` at zero tokens.
A positive route answer is now kept per bridge and wire model for the process; a refusal is never
cached, and a transport error, 404, or 5xx refuses exactly as before.
A consumer that tuned retries around the 2 s probe should expect a slow bridge to be admitted
rather than refused, and a hung bridge to take up to 30 s to refuse.

## 0.211.0

A run whose budget reservation is still open at the join barrier now settles instead of throwing.
The no-winner result carries `leakedReservations`, beside `teardownUnconfirmed`, so the tree and the
journaled spend still reach the caller; each entry names the assignment, label, child id, and
lifecycle stage that holds the ticket.
`spentTotal` on such a result is a floor, not a measurement, because the conserved-pool identity does
not hold.
A winner still fails loud on an open ticket, because that arm claims a complete total.
Consumers that implement `BudgetPool` themselves must add `attribute()` and `openReservations()`;
`reserve()` accepts an optional holder.
`runDirectoryHolderIsLive` reports whether a run directory's recorded holder is still the live
process that took the lock, so a caller no longer hand-rolls `process.kill(pid, 0)`, which cannot
tell a live holder from an unrelated process that later took the same pid.
A provider-stated dollar with no billing receipt behind it now carries `usdEstimated`, so
`usd - usdEstimated` reports only the money a provider is known to have billed.
No receipt is promoted: such a dollar keeps `usdKnown: false` and a dollar-capped run admits and
spends exactly what it did before.
Consumers that compared `usd` against provider billing should subtract `usdEstimated` first.

## 0.210.0

The public `Agent` and `DriveHarness` contracts expose optional `traceSource()` and `progress()`
observation methods so Runtime can preserve provider evidence through recursive supervision.
Existing agents remain valid because both methods are optional; consumers that snapshot or re-export
these structural types should regenerate their API records and adopt this release.
Provider Codex usage now decodes the nested raw envelope, so provider turns report their measured
token totals instead of settling as zero-valued unknown usage.

## 0.209.0

Budgets accept caller-named resources with explicit units, atomic reservations, measured refunds, and durable usage accounting.
Choose integer units such as GPU milliseconds, storage bytes, or API requests to preserve exact conservation across workers and restarts.
Missing, conflicting, or unknown enforced measurements close further admission while retaining the available evidence.
Streams, nested execution, cancellation, and replay share the same resource accounting contract.
Router transports can report the same receipts through `usage.resources`; retried calls retain incomplete measurement explicitly.
The package cohort uses Eval 0.180.0 and Knowledge 15.0.3.
Eval supervisor reports preserve individual resource receipts and their sources.

## 0.208.1

Retained and interactive runs use session identities accepted by Sandbox storage.

## 0.208.0

Provider executors select caller-declared child placements, preserve exact profiles, and bind configuration identity across retained recovery.
Cancellation preserves its source and worker spend, survives startup races, and reports observation timing and teardown uncertainty.
Linux checks run in isolated namespaces over disposable writable copies, with bounded output and explicit refusal when isolation is unavailable.
The process cleanup regression test waits for grandchild readiness before triggering its timeout.

## 0.206.1

Run cancellation observers tolerate a final filesystem event after the root run unbinds, while preserving errors from active observers.

## 0.206.0

Durable supervision discovery exposes top-level root begin timestamps, and materialized tree nodes preserve their spawn timestamps for ordering and duration views.

## 0.204.1

The runtime peer range admits sandbox SDK 0.38.x, including consumer-ready runtime-edge readiness from `waitFor("running")`.

## 0.204.0

Observers accept caller-owned structured evidence separately from task, output, and summarized trace.
Default analysis bounds serialized context with an explicit truncation marker and rejects unsupported JSON values before inference.
Custom analysis receives the full original context.

## 0.203.2

Peer messages no longer extend completed router work with another inference.
Tool results and supervisor steering still require their pending turns.
The learning guide distinguishes local model requests, sandbox prompts, session resume, and between-task adaptation.

## 0.202.0

Explicit provider turn failures now settle supervised children as `down`, retaining the failure reason, usage, and partial artifact.
Accepted failures remain failed through cancellation, teardown errors, and coordinator recovery.
Executor outcomes use the portable turn-result contract and remain separate from application output and scoring verdicts.
Malformed retained outcomes are rejected before storage.

## 0.201.0

Knowledge candidates preserve their declared pages directory and research state through freezing, experiment bundles, preparation, execution, and activation.
Prepared execution binds that scope to the signed candidate and rejects modified scope or research content.
Default scope retains existing candidate identities.
The dependency cohort requires Interface 2.5.0, Eval 0.176, and Knowledge 15.
Sandbox compatibility remains unchanged.

## 0.200.0

Retained provider children recover their original invocation from durable inputs, admissions, and results.
Scope restores live descendants and reservations before the parent resumes; parents and children then continue together.
Provider managers also retain their original task and accepted output, with incremental usage reconciled across recovery.
Nested recovery reconstructs managers through the existing profile builder and preserves their finalizers.
Recovery verifies request and execution identity and preserves uncertain work without dispatching a replacement.
Results reach content-addressed storage before environment cleanup.
Journal guards reject conflicting admissions and results; blob publication preserves existing content and refuses symlinks.

Remote coordination MCP requires authenticated, bounded requests and a caller-owned reachable endpoint.
Stable signing keys support credential verification after a local coordinator restart.
Providers must advertise runtime MCP attachments before Runtime mounts coordination beside the unchanged profile.
The legacy Sandbox create mapper rejects runtime attachments unless the consumer supplies an explicit mapper.
One-shot providers remain nonsteerable; the file run lock does not provide distributed fencing.
These changes do not establish deployed recovery or live provider conformance.

Canonical usage accounting deduplicates receipts and reconciles cumulative totals without counting them twice.
Partial and missing telemetry remain unknown.
Router supervisors and workers accept profile output limits and send them as `max_tokens` and `max_completion_tokens`.
Runtime requires Interface 2.4.0 for the portable attachment and token-limit contracts.
The official GEPA and SkillOpt wrappers share private Runtime controls without changing their public options.

Remove `iterationsToTraceStore`, `composeCertifiedProfile`, `composeCertifiedProfileFromWire`, `ProvisionedHost`, and `ResolveCtx`.
Use the existing analyst-loop flow and explicit AgentProfile execution or prompt composition.
Capability manifest types and `manifestFromProfile` remain available.

## 0.199.0

Profile component mappings can encode selected fields as JSON for Omni and other text-surface optimizers.
The existing validation preserves component names, exact application, complete candidates, and baseline isolation.
Whole-profile and named-component search keep their existing contracts.
The redactor preserves numeric profile token limits while continuing to reject credentials and invalid limit values.

## 0.198.2

A nested manager without an accepted finalizer output now persists an explicit `null` result.
Memory and file-backed replay can inspect its unassessed completion without a missing-blob error or serialization failure.
Its descendants' artifacts remain available, and completion does not become independently accepted delivery.

External workers now observe durable cancellation requests while waiting for completion.
Cancellation stops the active attempt and prevents successor dispatch.

## 0.198.1

Concurrent candidate recovery now reads terminal records before their staged outbox prerequisites.
This prevents valid concurrent publication from appearing corrupt while retaining checks for missing or mismatched outboxes.

## 0.198.0

Remove the `graph`, `primeintellect`, `conversation`, `knowledge`, and `environment-provider` package subpaths.
The separate graph engine and PrimeIntellect packaging adapter are removed.
Fixed profile graphs still use `runGraph` from `/kernel`; Prime harness execution remains supported.
Import conversation drivers, persona dispatch, journals, and knowledge improvement and activation from the package root.
Import environment providers and kernel types from `/kernel`, and candidate execution from `/candidate-execution`.
The root no longer duplicates candidate execution or kernel types, or exports internal conversation transport helpers.
Whole-profile improvement and its measurement and activation paths remain available.
Bench 0.9.0 uses the dedicated candidate execution imports and records their updated public type references.
Benchmark results retain judged artifacts, worker events, and measured usage across retries and failures.
Failed shots cannot win refinement; incomplete usage remains marked unknown.
Corpus harvesting reports analyst token usage, and inline executors emit the canonical completion event.

## 0.197.1

Concurrent recovery of a stale run-directory lock now grants ownership to one caller.
Lock acquisition, recovery, and release serialize mutations through an exclusive `supervise.lock.guard` directory.
Release retries transient contention for up to one second.
If a process dies during a mutation, confirm no mutation is active before removing the abandoned guard directory.
Invalid holder pids refuse recovery, and release preserves a replacement holder with a different process start token.
The dependency cohort uses Knowledge 14.0.3, which admits Eval 0.175 while retaining Eval 0.174 compatibility.

## 0.197.0

Spawn-capable children refuse execution when their provider has no coordination channel.
The refusal reports `unmountable-tool` before execution and does not consume a traversal.

`supervisePursuit` writes `result.json` beside `observer.jsonl` when the run settles.
The file holds the returned `SupervisedResult` verbatim as canonical JSON with stable key order, written once with `O_EXCL` and fsynced, so agent-eval's supervisor-run reader finds `kind` and `tree.root` without a wrapper.
A throw writes `failure.json` with the run id, pursuit id, time, and the error name and message.
A directory that already holds `result.json` refuses re-entry with an error that names the file; a `failure.json` alone does not block a corrected attempt.
`supervisePursuit` holds `supervise.lock` in the run directory for the life of the call and removes it on settle or throw.
A second call on a locked directory refuses and names the holder pid; a lock whose pid is dead is reclaimed.
`projectPursuit` reports one run row per `agent.run` attempt with `attemptIndex` and `resumeCount`, so a failed first attempt and the settled attempt that followed it are two rows and `error` appears only on the failed row.
Node rows and the shared `done`/`down` vocabulary are unchanged.

Runtime 0.197.0 requires Eval `>=0.175.0 <0.176.0` and installs Knowledge 14.0.2, which admits that Eval.
Eval 0.175.0 reads Runtime's `result.json` and `failure.json` as the run's terminal record and adds `agent-eval supervisor-run report`.

## 0.196.0

The sandbox usage ledger no longer throws on a harness receipt it cannot read.
`observe` returns a receipt with `tokensKnown: false` and the new optional `tokensUnknownReason` field on the `llm_call` event.
A consumer that caught the decoder's `ValidationError` reads those fields instead.
The leaf kernel and `driveBoxTurn` settle such a turn on its own outcome; the steerable session and `sumSandboxUsage` behave as before.
`BackendTransportError` carries `upstreamCode`, the bridge's own error class.
Driver retry settles `parse_error`, `not_configured`, and `capability_denied` after one attempt, so a profile that cannot materialize is no longer re-driven.
A delegates traversal charges `maxTraversals` only when a worker binds; a keyed re-spawn that deduplicates to a completed result spends nothing.

## 0.195.1

Provider failures now settle as failures.
An explicit provider `error` event, a failed status frame, or a failed terminal frame gives that managed child a failed outcome and preserves the nested provider error code.
Runtime no longer records such a child as `done`.
Incomplete token receipts keep `tokensKnown: false` and retain the reported floors.
A recoverable child task failure does not fail the parent turn.
Candidate-execution fixtures use protected trace writes.

## 0.195.0

Learning results now use Eval 0.174 and Knowledge 14.
Code improvement preserves Eval's native proposer result type.
The [learning audit](docs/research/learning-system-audit-2026-09-05.md) records the findings and the continuing-learning design.

### Exact strategy and code candidates

Strategy checkpoints require `checkpoint.executionRef`, which identifies callbacks, transports, baseline implementations, and external state.
Runtime also hashes profiles, settings, canonical JSON task payloads, and authored module bytes.
Changed inputs reject resume before their saved results can be reused.
Create a new checkpoint when these dependencies change.

`reflectiveGenerator` now requires `createImprovementProposalSource(context)` instead of a pre-bound proposal source.
Construct the proposer with `repoRoot: context.worktreePath` and use its signal and cost account for drafting.
Draft failures, stale file contents, and failed patch batches now reject the candidate.
The complete patch batch applies atomically.
Tracked diagnosis-only edits no longer become code candidates.

### Persistent lessons and research

Observer responses must match the declared schema.
Malformed responses and failed lesson writes remain errors in observation and harvest results.
Corpus records are detached immutable values, and file appends serialize conflicting IDs across processes.
Supervised knowledge updates execute the supplied profile without appending fixed research instructions.

## 0.194.0

### Profiles own recursive authority

Runtime now derives managed-node authority from each `AgentProfile` tool declaration.
A profile can use a Runtime coordination tool without a fixed role, and it can recurse only when it declares `agent_runtime_coordination_spawn_worker`.
Runtime no longer exports `supervisorPolicyPrompt` or injects a default supervisor policy.
Consumers must put their working instructions in the profile they run.

### Accepted direct submissions survive restart

`submit_result` now records an accepted result before it responds.
A resumed manager returns that result without starting another router or harness session, and concurrent passing submissions retain one accepted result.

## 0.193.1

### Bridge roots refuse unavailable work before allocation

Bridge roots now check model routing and their bulk admission lane before Runtime allocates a remote run identity.
Temporary route failures remain retryable, while an unrouted model remains terminal.
Pre-dispatch refusals record trusted zero spend and never send a cancellation for work that did not start.
Credential reads and interrupted preflights also complete before Runtime allocates the remote identity.
Caller cancellation remains an abort through route and admission reads.

### Provisioned supervisors no longer expire by default

`ProvisionSupervisorRequest.timeoutMs` now creates a lifecycle deadline only when the caller supplies it.
Omitting it lets the worker continue until cleanup or cancellation.

## 0.193.0

### Omitted code-mode deadlines no longer stop work

`CodeModeOptions.timeoutMs` now accepts `null`, and an omitted value no longer creates a
60-second deadline.
Code-mode programs continue until the manager cancels them or a caller supplies a positive
`timeoutMs`.
Consumers that require a wall-clock limit must now declare it explicitly.

### Live children can settle without a clock

`SuperviseOptions.childSettleGraceMs` and `SupervisorOpts.childSettleGraceMs` now accept `null`.
That value keeps the join open until every child settles or the caller cancels the run.
An explicit run deadline still bounds the join.
Omitted and zero values retain immediate teardown.

## 0.192.0

### Provider date snapshots retain model identity

Some providers report a resolved model as `<model>-YYYY-MM-DD`, `<model>-YYYYMMDD`, or
`<model>-YYYY-MM` instead of `<model>@<snapshot>`.
Runtime now validates those dated forms for identity matching, stream merging, and canonicalization.
Native dates remain distinct from opaque `@` fingerprints, and a different model family or invalid
date remains rejected.

### `runPersonified` forwards `resume`, `rootIdentity` and `maxLiveWorkers`

`RunPersonifiedOptions` carries three new optional fields, each forwarded to the supervisor the way `maxRestarts` is.
`resume` replays the journaled tree for `runId` before fresh work begins.
`rootIdentity` is the exact root profile/task identity the journal records; a resumable run passes the same one on the first run and on the resume.
`maxLiveWorkers` caps the simultaneously executing workers across the whole tree.

Before this, a second `runPersonified` call under a journaled `runId` could only throw `RuntimeRunStateError: supervisor: runId '...' already exists; pass resume: true to continue it or use a new runId`, and the caller had no way to pass `resume`.
A consumer that never reuses a `runId` needs no change.
A consumer that resumes a persona run passes `rootIdentity` on the first run as well, because the supervisor refuses a resume without one and refuses one that differs from the recorded root.

## 0.191.0

### A manager authors its own trace lens

`AnalystRegistry` was `{ kinds, run }` with no way to add a kind, so the menu of lenses a manager could apply to its children's traces was fixed before `supervise()` started.
`define_analyst` mounts beside `list_analysts` / `run_analyst` whenever the registry carries the new optional `register`, and its argument is a declarative definition:

```ts
define_analyst({
  id: 'handoff-loss',
  description: 'Did a worker lose context the parent had already established?',
  area: 'coordination',
  question: 'Where did a child re-derive a fact its parent had already given it?',
  instructions: 'Read every tool span. Cite the span that shows the re-derivation.',
  toolGroup: 'discoveryAndRead',
  model: 'anthropic/claude-opus-4',
})
```

DATA, NEVER CODE.
`TraceAnalystDefinition` also carries `prepareContext` and `postProcess` functions; those stay host-authored, because accepting a function from a tool argument would run model-written code inside a coordination handler.
A field the contract does not name is refused, not dropped — inside `limits` as well as at the top level.

`ANALYST_DEFINITION_BOUNDS` is enforced before any registry sees a definition: field byte ceilings, a `toolGroup` enum, investigation ceilings at twice agent-eval's own defaults, and a per-manager cap of eight that survives a resume.
Numeric limits are clamped rather than refused.
Every refusal is a tool result with a named cause and a `reason` the manager can re-author from — `invalid-definition` reports every failing field at once, and `register-refused` passes the registry's own message through, so a rejected model seat reaches the model that asked for it.
`run_analyst` refuses a kind that is not on THIS manager's menu, because the registry is shared by the whole tree and the menu is the grant.

Every accepted definition publishes an `analyst-defined` coordination event: the exact authored bytes, the kind admitted, and a canonical digest.
`FileCoordinationLog` persists it and `PriorCoordination.analystDefinitions` replays it, so an invented lens is reproducible and attributed to its owner.

`analystsFromRegistry` gains `authoring`, which compiles an authored definition through `createTraceAnalyst` and registers it.
The analyst version is derived from the definition's own digest, so the same words always compile to the same version and a finding names the exact text that produced it.

`defineAnalyst` joins `CoordinationVerbs` and the code-mode API, and `supervisorInstructions()` teaches the verb.

### A manager can read its own run

`read_journal` returns this manager's own coordination journal — every spawn it made, every worker that settled, every question raised or decided, every steer it authorized, every analyst finding — oldest first.
`CoordinationTools.history()` already held that log, but only the host process could reach it, so a driver that had already tried an approach had no way to see that it had.

```ts
read_journal({ sinceRow: 0, kinds: ['settled', 'finding'], limit: 50, maxBytes: 16_384 })
// -> { entries, nextRow, remaining, truncated, bounds, priorRows }
```

The read is BOUNDED: a row cursor, a record limit and a byte budget, all clamped rather than refused, with the accepted bound returned in `bounds`.
A record too large for the whole budget returns an `oversize` marker carrying its position, so the cursor always advances and a page cannot stall.
`row` counts from the first record of the RUN, not the process, so the cursor survives a restart; `priorJournal` seeds the rows earlier processes wrote.

It is REDACTED: every event passes through `resolveRedactor` — a domain hook composes IN FRONT OF the built-in scrub rather than replacing it — and the detach is unconditional, so a returned row shares no reference with live history whichever redactor is configured.

It is SUBTREE-SCOPED BY CONSTRUCTION: each manager builds its own toolbox over its own bus, and the verb takes no node, worker, run or owner argument, so no name reaches another manager's log.

`readJournal` joins `CoordinationVerbs` and the code-mode API, and `supervisorInstructions()` teaches the verb.

### A teardown failure is not an outcome

`streamProviderExecutor` released its environment in a `finally`, so ANY teardown error replaced the run's outcome.
Measured on three real boxes (agent-sdk#280): a second DELETE answered `409`, the rejection escaped the `finally`, and a run whose turn had completed — terminal event yielded, artifact produced, `spent.iterations: 1` — was reported as a failure.

Once the stream has yielded its terminal event the result is SETTLED.
A teardown failure after that is recorded as an `ExecutorTeardownWarning` on the settle record (`ExecutorResult.teardown`, carrying the error and the time) and never replaces the outcome.
Before any terminal event there is no outcome to protect, so the failure is still the outcome.
A turn that failed on its own keeps ITS cause: the teardown error rides along as `cause` instead of displacing it, which a bare `finally` could not do.

The second DELETE is gone too. The stream marks the environment released, so `providerAsExecutor().teardown()` does not delete it again — that double call is what the provider answered `409` to.
A teardown that genuinely fails now returns `{ destroyed: false, detail }` instead of throwing: unconfirmed cleanup is what the barrier journals as `teardown-unconfirmed`, and throwing would surface as a failure of work the executor already finished.
`Executor.teardown` gains the optional `detail`, and the deadline check reports it.

### Every refusal names its unmet condition

`submit_result` returned a bare `{ accepted: false, stop: false }`, and a check that THREW was swallowed into that same shape — a broken oracle and unfinished work were indistinguishable, so a manager resubmitted instead of reporting.
Every coordination refusal now carries a mandatory `reason` naming the unmet condition in words, beside a stable machine code in `error`.

`observe_agent` and `run_analyst` move their prose out of `error` into `reason` and adopt codes (`unknown-worker`, `worker-not-settled`, `trace-unreadable`), matching what `spawn_worker` already did.
`steer_agent` keeps the delivery code on `outcome` and adds the sentence; `downMessageRefusalReasons` holds one per `DownMessageDeliveryOutcome`.
`submit_result` separates a failed check from a thrown one and surfaces the thrown message, which was previously discarded.
Fail-closed behavior is unchanged everywhere.

### ask_parent answers no-parent instead of a receipt

`ask_parent` published the question on this manager's own bus and returned a receipt.
Nothing routes a question to a parent inbox, so at the top of the chain the question reached nobody and the manager waited — and under `failClosed` that blocking question then refused every `stop` for the rest of the run.

`ask_parent` now returns an explicit outcome: `queued-for-parent` when something took the question, `no-parent` when nothing did, with the reason and, on `no-parent`, the instruction that this manager is the last decider and must answer or defer the question itself.
Either way an `escalation` event is journaled record-only, so the durable coordination log holds every question the run raised and what became of it, and `PriorCoordination.escalations` replays it for an operator.

`CoordinationToolsOptions.escalateQuestion` is the seam a product installs to connect a real parent inbox.
A throw from it is an UNDELIVERED escalation, never a delivered one.
`stop`'s refusal names which blocking questions reached no parent and the exact way out, so the wait cannot be silent.

`supervisorInstructions()` teaches both.

## 0.190.0

### The harness's own rollout is a spend receipt

A codex seat driven through cli-bridge metered nothing.
Measured on one live seat: all 9 `metered` events read `{input: 0, output: 0, tokensKnown: false}` while 27,320,482 codex tokens sat in the run's own rollout directory.
1,453,948 of those (5.3%) belonged to three `spawn_agent` children the spawn journal has no row for at all.
cli-bridge forwards no `turn.completed` and no canonical usage frame, so the runtime had no receipt to read — while codex had already written the provider's counters to disk.

Name the store and the runtime reads it:

```ts
seams: {
  bridge: {
    bridgeUrl, bridgeBearer,
    harnessStore: { harness: 'codex', root: '/run/.agent-home/.codex', workspaceRoot: '/run/work' },
  },
}
```

The executor tails the store once per turn and credits the delta, so a turn is charged once.
A turn whose stream carried a receipt credits only the harness-native children, whose own counters the parent's receipt never contains.
A turn with no receipt credits the seat and its children.

`root` must be the run's OWN store.
An ambient host store credits this run with another run's files; `workspaceRoot` rejects a session whose recorded working directory is somewhere else.
A harness with no reader is refused loudly — only `codex` is readable today.

Nothing changes for a caller that names no store.

### Where a token count came from

`Spend.tokensProvenance` and the `tokens` usage event's `provenance` state which receipt a number came from: `'stream-receipt'`, `'harness-store'`, or `'mixed'`.
ABSENT means the executor's live stream, which is what every path reported before, so a run that reads no store settles byte-identically.
A store read is the provider's own number and still carries `tokensKnown: true`; the marker says the evidence is a file the harness wrote rather than an event the transport forwarded.
The channel folds through `addSpend`, the settlement, the live `observe_agent` read, and the OTLP span as `tangle.supervise.tokens_provenance`.

### Reading a codex rollout directly

`readCodexRolloutSession` and `createCodexRolloutStoreReader` are exported for a caller reconciling a finished run.

A forked child rollout prepends the parent's rows with rewritten timestamps.
Reading the file's final `total_token_usage` as the child's spend overstates it — measured 723x on one real 2026-08-14 child.
These readers never report a file total.
They isolate the fork boundary and report the delta from it, and a fork they cannot isolate reports `boundary: 'unresolved'` with no usage at all, because an unattributable number is worse than an absent one.

### `/candidate-execution` describes a workspace tree without holding it

`describeWorkspaceTree(dir, options)` gives a directory tree one content digest.
It streams every file, so the largest file in the tree does not decide whether the tree can be described.
`captureAgentCandidateWorkspace` still returns one `Uint8Array` and still refuses a tree above its byte limits; use the tree digest when you only need identity.

Two policies decide what the walk does with an entry it will not describe.
`onEscapingLink` covers a link that is absolute, leaves the tree, or does not resolve.
`onMissingEntry` covers an entry that vanished between the directory read and the walk.
Both default to `refuse`, which is correct for an input seed.
Pass `exclude` when you describe a tree that a live run wrote.
An excluded entry is never followed, and both the entry and the reason are hashed, so two trees that differ only in an exclusion cannot share a digest.

`seedWorkspaceTree({ source, destination })` fills a workspace entry by entry and returns the digest of what it seeded.
It never overwrites an entry the destination already holds, and it copies a link verbatim.

Pick the algorithm by what you compare.
`tree-v1` records exact permission bits.
`portable-tree-v1` records Git's two file modes, so a digest survives a checkout whose umask differs.

The streaming manifest surface now resolves from `/candidate-execution` as well: `scanMaterializedWorkspaceManifest`, `verifyMaterializedWorkspace`, `candidateWorkspaceManifest`, `WorkspaceScanOptions`, and `WorkspaceScanLimits`.

### A worker whose spawn was refused before it ran gets a second chance

`driverRetry` guards the root only.
A worker that dies is typed into a `down` settlement, which is the right shape when the worker ran.
It is the wrong shape for `host-executor: acquire timeout after 60000ms`, a queue refusal the bridge emits before any harness child exists.

`SuperviseOptions.workerRetry` re-enters such a spawn.
`onWorkerRetry` reports every re-entry, so a saturated executor reads as waiting rather than as a worker that took longer.
Omit both and nothing changes.

The seam is fail-closed on two proofs that the attempt did no work.
The error must carry a pre-spawn signature, and the attempt must have yielded no execution event.
An attempt that streamed anything may have metered a provider call, so it stays fatal.

`isPreSpawnExecutorFailure` is the predicate.
It answers "did this fail before any provider call", not "is this an infrastructure hiccup".
`ECONNRESET`, `fetch failed`, and a 5xx are transient transport failures and are not pre-spawn failures; add your own admission signature with `workerRetry.additionalPreSpawnSignatures`.

`withWorkerSpawnRetry` composes the seam onto a caller-owned worker seam, and `retryPreSpawnRefusals` wraps one executor directly.
Re-entry calls `execute` again on the same executor object, so the kernel's materialization attestation and the bound session id are the ones it admitted.

## 0.189.0

### `peerMail` reaches a backend-derived worker

`supervise({ peerMail: true })` mints one capability URL per spawn and hands it to `WorkerSpawnContext.peerMailUrl`.
Nothing mounted it, so only a caller-owned `makeWorkerAgent` could use the feature — and that seam replaces the authorized worker path, which costs `authorizeSpawn`.

`workerFromBackend` now mounts the endpoint for you.
It rides the bridge's `runtime_attachments`, under the reserved alias `agent-runtime-peer-mail`, the way a driver receives its coordination MCP.
The authored profile does not change, so the canonical profile digest a durable bridge session binds does not move.
The mount runs after `authorizeSpawn`, so the authorization chain does not change.
A `bridge` worker calls `send_mail` and `read_mail` as native tools.

Read the backend before you turn `peerMail` on.
`router`, `router-tools`, and `provider` workers run no MCP client, so they mount nothing and `peerMailUrl` stays yours to use.
Every other backend now REFUSES the spawn: a sandbox box or a local CLI harness receives tools only through its materialized `AgentProfile`, and a per-process capability URL written there would move the profile digest.
Mount the endpoint yourself through `makeLeafAgent` or `makeWorkerAgent`, or drop `peerMail` for that run.

### Candidate profile files keep their execution root

Runtime preserves the materializer's `agent` and `workspace` roots through preparation and exact execution.
Pi agent-root files use a private profile root outside the task and candidate workspaces.
Workspace-only callers remain compatible without a profile root.

Runtime consumes Materializer `0.19.x`, which carries rooted profile-plan evidence.

## 0.188.0

### The cohort moves to agent-knowledge 13

`agent-knowledge` `^13.0.0` replaces `^12.0.2` in the catalog and the release cohort.
Knowledge 13 reads a check's execution facts from two new `CheckExecution` fields, `killedBySignal` and `outputTruncated`, and grades a parse the deadline killed as `unrunnable` instead of "does not parse".
It also runs every check through `agent-eval`'s `runBoundedProcess`, so one bounded process runner serves the whole stack.
A consumer that only reads a `CheckExecution` needs no change; a consumer that produces one supplies the two fields.

## 0.187.1

0.187.0 was tagged but never published (its release check failed on a stale lockfile), so this release carries the whole cohort. The `agent-eval` peer floor is 0.172.1.

### `Spend` reports the platform box time a run consumed

`Spend` carries three new optional fields.
`boxMinutes` is platform box wall time in minutes.
`boxMinutesKnown` is `true` only when the record states that time.
`boxMinutesProvenance` is `observed`, `estimated`, or `uncaptured`.

The sandbox executor fills them from the box lifetime it watches.
It starts the lifetime when it acquires the box.
It closes the lifetime when the platform acknowledges the delete.
That number is derived, so it reports `estimated`, never `observed`.

Read the channel before you read `usd`.
A run on a subscription seat pays no marginal dollar for a model call.
Box time is then the only real resource that the run consumes.

Three rules protect the number:
- A run that used no box carries none of the three fields.
- A run whose box time nobody measured carries `uncaptured` and no number.
- The number is never `0` for an unknown, because `0` claims a measurement.

The conserved budget pool does not reserve against this channel.
A reservation needs a ceiling that a caller declared and a number that the pool can trust.
`Budget` declares no box ceiling, and a derived number is not a platform receipt.
`src/runtime/supervise/budget.ts` holds the rule.

`LoopResult` and `Iteration` carry the same measurement in milliseconds, as `boxLiveMs`.
`boxLiveMsKnown` is `false` when the number is a floor.
A lineage box and a same-sandbox box report no lifetime.
The loop reaps them after it builds its result, so no iteration can close them.

The channel reaches the durable record.
`preserveUnknownTelemetry` copies it from the terminal artifact onto the settled spend.
A streaming executor puts no box time on its usage stream, so this is the only path.
`PursuitNodeProjection` then carries a `platform` block, typed as `PursuitNodePlatform`.
Read that block beside `cost`, not inside it.
A seat run reports a true `$0` and real minutes; one combined figure hides which one is missing.

### `Spend.usd` carries the per-prompt cost the platform reports

`PromptResult.costUsd` is a sibling of `usage` on a terminal sandbox event.
The usage reader read only `usage`, so it dropped every dollar the platform reported.
The reader now carries that number to `Spend.usd` with `usdKnown: true`.
The runtime prices nothing there, so the number is a receipt.
A terminal event that reports no number still leaves the dollar channel unknown.

## 0.186.0

### An environment provider is now a composed backend, not a wiring exercise

`createExecutor({ backend: 'provider', provider })` consumes any `AgentEnvironmentProvider` — a Tangle provider in production, or any object satisfying the contract.
Runtime depends on no provider package, and it does not need to.
`examples/provider-executor/` runs one profile through a provider offline, both as a leaf factory and as `SuperviseOptions.backend`, and `docs/canonical-api.md` names the seam.

Do this instead of wrapping the provider's own client to reach a create field.
A wrapper is invisible to Runtime, so its create options are absent from every record the run produces.

### A caller-owned session credential can reach a provider environment

`ProviderExecutorOptions.promptOptions` carries per-run Sandbox prompt options into every streamed turn, with the same name, type, and kernel-owned exclusions as `ExecCtx.promptOptions` on the sandbox path.
Put a subscription seat's `backend.model.authMode` and `authFiles` here, never in the `AgentProfile`: a profile is portable and a credential is not.
The runtime merges it UNDER each turn, so a `taskToTurn` field wins and `providerOptions` merges one level rather than replacing.
The steerable provider path reads the same declaration.

A turn-level `model` is refused with a `ValidationError`.
This executor's materialization record names the model from `AgentProfile`, so an override would record a model the provider did not run.
Declare the instrument on `AgentProfile.model`.

### A provider worker can be scored against its live environment

`ProviderExecutorOptions.validator` takes the sandbox seam's `Validator` contract.
`validate` runs before the environment is destroyed, so `ValidationCtx.box` can read files and run commands in the environment it grades; every other supervised hook fires after teardown and can only read the artifact.
The verdict becomes the settled artifact's verdict.
A validator combined with `steering` is refused, because a steerable session is a multi-turn session on one environment rather than a scored single-shot leaf.

### Readiness stays the provider's contract

`provider.create` resolving means the environment can take a turn, and this seam adds no readiness wait of its own.
`acquireSandbox` exists because a raw `SandboxClient.create` returns before the box is ready.
A second poll here would hide a provider that does not honor the contract.

### What a consumer must do differently

Nothing is removed and nothing changes shape for existing callers: `promptOptions`, `validator`, `ProviderPromptOptions`, and `ProviderLeafOut` are additions.
A caller that reaches a provider create field or a session credential through a client wrapper should move it onto the seam.
### Driver persistence tracks the deliverable, not the spend

The root-driver retry decided whether an attempt earned another one from two numbers.
It read the pool tokens spent and the count of settled children.
Neither number says whether the run produced what it owed.
Measured across 1,422 settled discovery-lab runs on 2026-09-01, that reading retried the runs that left nothing 629 of 827 times (76.1%).
It retried the runs that left an artifact 21 of 399 times (5.3%).

`DriverProgressMark` now carries `contract` and `deliveredCount`.
While a declared completion check is unmet, spend and settlements alone are no longer progress.
Only a delivery resets the no-progress counter.
A delivery is an accepted submission, one more child that passed the check, or the contract that turns met.
A caller that declares no completion check reports `contract: 'none'` and keeps the previous behavior exactly.

### A driver that finished without delivering can be sent back

A harness owns its own turn loop, so it ends when it decides that it is finished.
It can decide that while the run has produced nothing.
In the same measurement, 376 of 376 winning runs ended on the driver's own completion.
The completion gate could label such a result invalid, but it could not send the driver back for the deliverable.

Set `SuperviseOptions.repromptOnUnmet` to re-enter the same live session with the unmet items.
The re-entry uses the retry path that already exists.
It keeps the same scope, the same coordination server, and the same live children.
It crosses the same budget, deadline, abort, and attempt bounds that a retry crosses.
Use `onUnmetContract` to compose the instruction, or return `'stop'` to end the run.
The option needs a `deliverable`, and Runtime refuses it for a router-brained supervisor.
Runtime never re-prompts a run that the coordination server already stopped.

## 0.185.2

### Portable profiles call direct providers with their model identifier

An `AgentProfile` can qualify `model.default` with the selected `model.provider`.
Direct provider execution now removes that exact provider prefix before it sends the request.
Runtime preserves a different prefix because it can identify a nested provider route.
CLI Bridge still receives the complete `runner/provider/model` route.

## 0.185.0

### Interface 2 workspace paths reach Tangle Sandbox correctly

Runtime now carries base workspace paths from Interface 2 through environment creation.
The Tangle Sandbox adapter maps repository paths to its relative `cwd` option.
It rejects host paths because Sandbox does not accept host filesystem paths.

This release consumes Eval `0.171.0`, Knowledge `11.0.0`, Interface `2.0.0`, Agent Core `0.9.6`, and Profile Materialize `0.18.1`.
It also consumes Sandbox `0.36.1`.
The Sandbox peer range is `>=0.36.1 <0.37.0`.

## 0.183.0

### The coordination spawn tool is now `spawn_worker`

**BREAKING:** a prompt or a profile that tells an agent to call `spawn_agent` must now say `spawn_worker`.
Three surfaces change together.
Any prompt, skill, or authored profile text that names the tool must use the new word; the shipped `supervise` and `codemode` skills already do.
`coordinationVerbNames` is an exported constant whose members changed: it now lists `spawn_worker`.
A code-mode program must call `api.spawn_worker(...)` instead of `api.spawn_agent(...)`.

The codex CLI publishes its own tool named `spawn_agent`.
A harness mounts an MCP tool under a prefix built from the server name, so the two names do not collide on the wire.
They collide in prose.
An agent reads a bare tool name out of its prompt, and on codex the bare word `spawn_agent` reaches the harness's own spawner.
The runtime never sees that call.
The worker it starts gets no journal row, no reservation from the conserved budget pool, and no grade, while it runs and spends real tokens.

The runtime's own word for the spawned thing is a worker: `workerId`, `maxLiveWorkers`, the per-worker budget.
No known harness publishes `spawn_worker`.

One downstream effect is a correction, not a regression.
`agent-eval` classifies a tool call as a harness sub-agent action when the tool name contains `spawn_agent`.
The prefixed name `agent-runtime-coordination_spawn_agent` contains that text, so the runtime's own children counted as harness-internal sub-agent actions.
Under `spawn_worker` only true harness sub-agents match, and a supervised run now reports its children as its own.

`harnessNativeTools` (`./mcp`) records the sub-agent tools each harness publishes to its own model, with the source of each list.
`collidesWithHarnessNativeTool(name)` reports the harnesses that publish a name.
`harnessNativeToolNames(harness)` reports one harness's list, or `undefined` when no list has been sourced for that harness.
Read one before you name a new coordination verb.

The registry is a list of names to avoid.
Nothing reads it on a hot path, and an entry disables no harness feature.

## 0.182.0

### Codex sandbox workers pay their tokens into the budget pool

A harness can report its token usage only inside its own event.
Codex reports the tokens of a turn in `turn.completed`, which rides the transport as a `raw` event.
Codex emits no canonical usage event at all.
A codex sandbox worker therefore settled with `tokensKnown: false` and paid nothing into the conserved budget pool.

`decodeHarnessUsage(event, harness)` reads one event with the named harness's adapter and returns a `HarnessUsage`.
A named harness with no adapter reports nothing; it never reads with a different harness's adapter.
The function tries every registered adapter only when the caller names no harness.
It returns `undefined` for an event that carries no harness-native usage.
It throws a `ValidationError` that names the field when a reported counter is unreadable.
A `turn.completed` with no `usage` member reports no usage, which leaves the tokens unknown rather than zero.

One reader parses codex's usage record for both surfaces that read it.
`runLocalHarness` reads the record off `codex exec --json` stdout, and the sandbox decoder reads it off the stream.
Both hold the same field policy and the same two invariants: `cached_input_tokens <= input_tokens` and `reasoning_output_tokens <= output_tokens`.
`cache_write_input_tokens` is optional, because the codex CLI reports it and a provider-normalized capture omits it.

`createSandboxUsageLedger(harness)` accounts one turn over both usage sources.
`observe` credits a canonical usage event as it arrives.
`settleTurn` credits the harness receipt only for a turn in which no canonical usage arrived.
It also resets the ledger for the next turn.
A turn that reports both sources is therefore charged once.

Four surfaces now meter a harness-native receipt through this ledger:
the leaf kernel `runAgentRounds`, the steerable sandbox session, the box turn behind `runAgentTask` / `runAgentTaskStream` / `handleChatTurn` / `collectAgentTurn`, and `sumSandboxUsage`.
Each of them settles the ledger when its turn ends and again on its error path, so a turn that failed after its receipt still pays what it spent.
A codex sandbox worker now settles with `tokensKnown: true` and the numbers codex reported.

`tokensIn` is the provider's total prompt count, and the prompt-cache counters classify a part of that total.
`tokensOut` is the provider's total completion count.
Codex counts reasoning tokens inside `output_tokens`; the kernel does not add them again.

`sumSandboxUsage` never throws.
A harness receipt it cannot read is skipped, the result reports `tokensKnown: false`, and the new `tokensUnknownReason` field carries the decode message.
The steerable session does not abort on such a receipt either.
Whether the work succeeded and whether its spend was measured are different facts.
The worker keeps its own outcome verdict, reports `spent.tokensKnown: false`, and names the reason on its settlement.
A correct worker is therefore still selectable as a valid winner.

`parseCodexTokenUsage` returns the optional `cacheWriteInputTokens` counter, and reports every failure as a `ValidationError`.

## 0.181.0

### Per-prompt sandbox options ride every kernel prompt

`ExecCtx` gains an optional `promptOptions` field, typed as the Sandbox SDK `PromptOptions` without `sessionId` and `signal`.
The leaf kernel, the sandbox lineage (`start`, `continue`, `fork`, and the poll variant), `openSandboxRun`, and the steerable session forward it verbatim into each `streamPrompt`.
Use it for a session-scoped credential in `backend.model` (`authMode`, `authFiles`), a `timeoutMs`, or a `context` block.
The kernel keeps ownership of `sessionId` and `signal`: both are removed from the supplied value and applied last, so a caller cannot make every fanout iteration share one server-side session.
The no-box `SandboxClient` seams read `signal` and discard the rest.

A `promptOptions` value that is present but is not an object is a `ValidationError` before any box is created, on both the leaf kernel and the steerable session.

`SandboxLineage.fork` accepts an optional trailing `promptOptions` parameter.
A BYO `SandboxLineage` implementation must forward it to each branch's first prompt.
No other consumer change is required.

`loopDispatch` and `loopCampaignDispatch` accept `promptOptions` beside `sandboxClient`.
The dispatch forwards it into the `runAgentRounds` context of every cell, so a campaign runs each cell on the supplied credential.

A boxless `SandboxClient` seam now refuses a per-prompt `backend` or `model`.
`inlineSandboxClient`, `localSandboxClient`, and the in-process MCP executor throw a `ValidationError` that names the seam and the key, because an in-process executor has no box to reconfigure.
`inProcessSandboxClient` refuses a `backend` but still delivers a per-turn `model`, because its `onPrompt` callback receives the verbatim options and is the executor that can honor one.
A value that is present but is not an object is refused at these seams too, on the same rule the kernels apply.
These seams accept and ignore every other per-prompt option.

### Codex sessions: harness-native raw events no longer abort the stream

A `raw` transport event carries the harness's own event.
Its payload names a harness-native type, such as codex `thread.started` or `turn.completed`.
The canonical parser no longer reads that payload as a canonical event type, so a codex session runs to completion.
Every other transport type keeps the guard that rejects a payload type different from the envelope type.

## 0.178.0

### Retained native continuations expose control at admission

Retained run handles now expose `beginNativeContinuation()` with separate admission and terminal-result promises.

The handle installs the provider's exact continued-run reference before admission resolves, so status, events, and cancellation can target an active continuation.

This release requires `@tangle-network/agent-interface ^1.8.0` for the admission-control capability and callback contract.

Consumers that call `beginNativeContinuation()` must use a provider that advertises
`nativeContinuation.admissionControl: true`.
Existing `continueNative()` calls retain their terminal-result behavior.

## 0.177.0

### Supervisor connections use an explicit public contract

`ProvisionSupervisorConnection` no longer exposes `credentialRef`. Runtime does not resolve or persist that value, so the inert field is removed from the kernel and TUI APIs.

Worker and run cancellation records now use the shared durable writer. Each replacement fsyncs the file and its containing directory before readers can observe the complete record.

Candidate claim records keep their asynchronous writer because lease authorization must run immediately before link publication.

This release requires `@tangle-network/sandbox >=0.34.0 <0.35.0`.

## 0.176.0

### Durable provider-backed workers use exact terminal replay

Provider-backed supervisor workers now delegate terminal attach and replay to Sandbox's exact session handle.

Runtime preserves server-issued cursors, completion, disconnect and reconnect, duplicate-event, cancellation, and restart semantics without reimplementing the Sandbox contract.

This release requires `@tangle-network/sandbox >=0.34.0 <0.35.0`.

## 0.175.0

### A release killed between its two journal events no longer runs its node twice

`release()` journals the envelope pin (`node-inputs-resolved`) and then the wave consumption (`join-state`). A process killed between them left an instance pinned while its gating edges still read satisfied, so the restart both re-entered the pinned instance AND released a second one — the node executed twice in one resumed segment. A consumer's external effect fired twice through that window (agent-dev-container's workflow scheduler, which now refuses to resume non-idempotent actions through the same window).

The fold records wave consumption on the instance, and a restart that finds a released instance without it journals the missing `join-state` before spawning — re-deriving the SAME decision the crashed process made, because its gating edges are folded exactly as they were when it released. tests/graph/replay.test.ts (since removed) kills at the pin and asserts the node runs exactly once.

## 0.174.1

Two graph-engine resume fixes, exposed by running agent-dev-container's real `pr-review-with-approval` workflow template on the engine (#1011).

- **A resume released the pool from dead children.** A spawned child that never settled kept its budget reservation across a restart. An `inline` executor runs inside the process that spawned it, so the process death proves the child dead; `uncertainSpawnBudgets` now charges only runtimes that can re-attach (bridge, sandbox). Before the fix, a restart after a mid-flight crash could refuse the next metered node `budget-exhausted` and end the run `unreachable-terminal` — invisible to the all-pure replay test, whose nodes reserve nothing.
- **Abort reaches a parked run.** A run suspended under `waitForWakes` waited only for a wake, so a host could never shut it down. The wait now races the abort signal, and the run ends `no-winner: aborted`.
- **The ADC substrate spike ships as an executable proof** (tests/graph/adc-workflow-spike.test.ts (since removed)): the real template lowered to an `EngineGraphSpec`, approve and timeout paths, the human park across a process restart, kill-anywhere replay at every journal boundary over metered HOST kinds, the conserved pool as `maxRunCostUsd`, and the engine settles projected onto the `actionResults` shape the ADC run detail reads.

## 0.174.0

### `keepGoing` and `score`: spend the whole shot budget, ship the best tree

`agenticGenerator`'s `Verifier` answered one boolean, and `ok` carried two meanings at once — "this tree is shippable" and "stop now". The shot loop returned inside `if (result.ok)` and `AgenticGeneratorOptions` exposed no field to override it, so ordinary best-of-n could not be expressed: a caller who wanted to spend the shots it was given and keep the best tree had no way to say so.

A consumer building best-of-n hit exactly that and encoded it by hand (agent-lab's playproof study, projects/playproof/verify-budget.ts (since removed)): reject every shot but the last whatever it measured, score each tree as it is produced, and physically write the best program back into the worktree just before the last shot is accepted — because with only one boolean, "ship the best tree" has to mean "make the best tree BE the worktree". Their measured runs are why it matters. Under first-acceptance-wins, 1 shot of 3 fired and the program that shipped was never once run by its author. Under the workaround, 3 of 3 fired and every shot ran its own program.

`VerifyResult` gains two optional fields, so three separate questions get three separate answers:

| field | question | omitted |
|---|---|---|
| `ok` | is this tree shippable | unchanged |
| `keepGoing` | should the budget stop here | the first passing tree ends the candidate, exactly as before |
| `score` | how does this tree rank against the other passing trees | every passing tree ties, so the later one wins |

- **The loop owns the restore, and that is the point.** A passing tree whose verifier asks for another shot is snapshotted as a Git tree object (staged into a private index, so the index the driver commits from is untouched). When the budget ends, the highest-scoring tree is put back into the worktree — content, added files, and the removal of files only a losing shot wrote — and the restore is proved by re-snapshotting and comparing tree ids before the candidate is returned. The caller ranks; the runtime moves the bytes. Without this half, every caller wanting best-of-n still hand-rolls the write-back, which is the thing being fixed.
- **Compatibility is an explicit gate, not a claim.** `tests/agentic-generator.test.ts` drives the real `agenticGenerator` with a verifier returning today's shape and asserts today's behaviour: 1 of 3 shots fires, the disposition stream is exactly `['accepted']` with `restoredFromShot: null`, and the accepted shot's own tree is what lands. A second gate holds the failure path — a verifier that never passes still feeds `verification FAILED` into the next shot and still ships nothing.
- **A last shot that breaks or reverts the change no longer costs the candidate.** A banked tree passed verification, so it ships even when the final shot ends on a broken or empty tree. The failing shot's own `rejected` disposition is still emitted first, so its evidence survives. The invariant is intact: a tree that failed verification is never what ships.
- **A tie keeps the LATER tree.** It is already on disk, so no restore is needed, and it is the author's own refinement of the tree it tied with.
- **A set of trees that cannot be ordered fails the run.** Scoring one passing tree and not another throws rather than guessing an order, and a non-finite score throws. A tree that FAILED verification is never ranked, whatever it scored.
- **`onShotDisposition` gains `kept`**, the shot that passed and was sent back: it carries the `score`, whether the tree `best`s the candidate so far, and the verifier's `feedback`. `accepted` gains `restoredFromShot` — non-null is the record that best-of-n moved bytes rather than only ranking them.
- **The next-shot note is new text for a new state.** A passing tree sent back is told `verification PASSED`, that shots remain, and that the best version it produces is the one that ships — not the `verification FAILED` note, which would be a lie.
- **`cli-worktree`, `cli-in-place` and `commandVerifier` are unchanged.** This is the verify/shot-loop contract only; `commandVerifier` still answers `{ok:true}` / `{ok:false, feedback}` and still stops at the first passing tree.

## 0.173.0

### `cli-in-place`: a local coding CLI on the worktree you hand it

`agenticGenerator` asks for one thing from `executorForWorktree(worktreePath)`: compute that edits **that** directory. The whole multi-shot loop rests on it — a shot that dirties the tree but fails `verify` feeds the failure into the next shot, and the next shot resumes on top of its own broken edits because the worktree persisted. Until now no published placement did that for a local coding CLI, which a consumer measured backend by backend:

| backend | measured behaviour |
|---|---|
| `cli` | refused at admission — "streamAgentTurn: exact executor did not materialize a known model identity" |
| `cli-worktree` | cuts a worktree of its **own** under the path it is handed; the author's edits never reach the supplied directory, so every shot reads as an empty tree |
| `bridge` | the documented in-place placement, but it needs a running cli-bridge |
| `provider` | the open extension point, and it does declare a model — but `harnessInvocation` and `runLocalHarness` are exported from no entry point, so the mapping cannot be built outside this package |

`createExecutor({ backend: 'cli-in-place', workspacePath })` closes it. It runs claude-code / codex / opencode / pi in the directory it is given: the edits **are** that directory, and they are still there for the next spawn. `createInPlaceCliExecutor` is the same leaf as a direct `Executor`.

- **`cli-worktree` is unchanged.** Cutting its own worktree is correct for a fanout of candidate authors that must not clobber each other, and for a caller whose deliverable is the patch. This is a second placement beside it, not a change to it. The two share one physical act — the same profile materializer, the same `harnessInvocation` mapper, the same spawn — so neither re-derives argv.
- **The workspace holds the author's edits and nothing else.** Because the directory persists, so would the profile inputs materialized into it, and an untracked settings file would read as an author edit. They are removed before the call returns, whether the run succeeded, threw, or was cancelled. `existingFiles: 'reject'` is what makes that removal safe: a plan file whose path is already occupied refuses the run before the harness starts, so nothing removed can be a file the caller put there. A directory the harness put its own work in is kept.
- **The admission check is untouched.** A raw `cli` placement is still refused for declaring no model identity. This leaf declares its concrete profile model, so it satisfies the same check and the shot receipt names the harness, provider and model that ran. Its `Spend` marks `tokensKnown: false`, because a harness CLI reports no usage receipt and `{0,0}` is a floor, not a measurement.
- **`agenticGenerator` checks the binding before it spends.** A `cli-in-place` placement whose `workspacePath` is not the candidate worktree is refused, the way a `bridge` placement with the wrong `cwd` already was. Both comparisons now resolve the two paths first, so a macOS `/var` → `/private/var` symlink is not a false mismatch.
- **No reproducible-Codex mode here.** That mode stages an executable and a write probe into its working directory, which a caller-owned workspace is not the place for; use `cli-worktree` with `codexReproducible` for the isolated, metered Codex run.

## 0.172.0

### The run's deadline is a wall-clock instant, taken from one expression

A graph run that declared any `budget.deadlineMs` lost every child at spawn (#995). The journal showed the whole life of a worker in five milliseconds: `spawned`, `materialized status unknown`, `settled status down reason "child deadline exceeded" spent.ms 0`. The run ended `no-winner/all-children-down` about three seconds after launch. A resumed run was correct, and a run with no deadline was correct, which is why the suites stayed green.

Two clock domains met inside one number. `createBudgetPool` derived its absolute deadline as `restore.absoluteDeadlineMs ?? now() + root.deadlineMs`: an instant when the caller supplied one, whatever `now()` returned plus a duration when the caller did not. `openGraphRun` passed a RUN-RELATIVE clock (`args.now() - runEpochMs`, which starts at ~0) and supplied `absoluteDeadlineMs` only on the resume path. So a fresh pool read `10800000` where the scope reads an epoch instant — `1970-01-01T03:00:00Z`, long past — and `armDeadlineTimer` fired at delay `0` for every child. Dropping the CHILD deadline changed nothing, because `boundedChildDeadlineAt` returns the parent bound when the child bound is absent and `Math.min(parent, child)` when both are present: the mis-scaled parent won either way.

`createBudgetPool(root, runStartedAtMs, restore?)` now takes the run's start INSTANT in place of a clock, and derives `runStartedAtMs + root.deadlineMs` (or `0` for a root that declares no deadline). One expression serves the fresh path and the resume path, so the two cannot disagree. `BudgetPoolRestore.absoluteDeadlineMs` is deleted: a resumed pool passes the ORIGINAL root instant, which is what "restart never slides the deadline" always meant, and the pool now holds no clock at all — a caller cannot hand it a run-relative one and read a duration back where an instant is expected. A non-finite or negative instant is refused at construction.

**Breaking for a direct `createBudgetPool` caller**: pass an instant (`Date.now()`) where a clock (`Date.now`) was passed, and drop `restore.absoluteDeadlineMs`.

## 0.171.0

### Code mode over the coordination verbs — the pattern, and an honest boundary

Replaces the router-only CodeAct node from 0.169/0.170 with code mode as Cloudflare ("Code Mode") and Anthropic ("code execution with MCP") define it: generate a typed API from the tools' schemas, expose exactly two tools (`search`, `execute`), and let the model write one program instead of paying a round trip per call.

`codeModeSupervisorTools(runner, options?)` (new, `/kernel`) returns a `ResolveSupervisorTools` that puts a supervisor in code mode:

- **`search`** answers TypeScript declarations GENERATED from the live grant — `context.coordinationTools()` (new on `SupervisorToolInvocationContext`) exposes the static face of the same descriptor objects the verbs are served from, so the API cannot drift from what is mounted. Progressive disclosure: seven verb schemas leave the model's context; an optional `query` filters.
- **`execute`** lints the program and runs it through the `runner`. Every `api.<verb>(args)` call dispatches through `context.verbs` — the IDENTICAL kernel path an MCP verb crosses (authorization, the conserved pool, the journal; "there is no second spawn path"). Results are detached (JSON round-trip, the same copy the MCP transport makes) before they re-enter the program, so in-code calls cannot mutate live coordination state. A test proves the kernel path off the journal: ONE `execute` call spawns two workers, and two `spawned` + two `settled` child records appear in the run's tree. This is the coordination surface as a **dynamic workflow system** — the model authors the workflow as code at runtime and the kernel meters and records every edge.
- **The lifecycle verbs are not in the API, and `search` says why**: `submit_result`, `stop`, `ask_parent` stay model tools — a program that could settle the run would be a second brain.

**The execution boundary is a required, deliberate choice — not a fake default.** The sources isolate execution in a real boundary (Cloudflare a V8 isolate, Anthropic out of process); this is what makes "let the model write code" safe. This runtime ships no isolate, so `codeModeSupervisorTools` REQUIRES a `CodeModeRunner` — there is no silent default. `unsafeInProcessRunner()` is provided for TRUSTED output only (an eval harness, an offline test, a model you control) and is named for what it is: `node:vm` shares the host realm, so `api.<binding>.constructor` reaches the host `Function` — it is not a security boundary, and a test asserts that escape rather than hiding it. A whole-program deadline gates further `api` calls after it fires, but in-process code cannot be interrupted (a pure-microtask loop starves any timer), which is the same reason the sources isolate. For untrusted models, supply a jailed runner. An earlier draft shipped `vmCodeRunner` as the silent default and claimed the sandbox's only capability was the bindings; an adversarial audit proved that false, so the default was removed and the claim corrected.

`examples/code-mode/` runs the whole thing offline ($0) with `unsafeInProcessRunner()`: 3 model turns where the tool-calling shape pays 6+, journal excerpt printed as proof.

**Deleted:** `codemodeKind`, `CodeOperation`, `CodeAuthor`, `CodeRunner` (graph), `inlineCodeRunner`, `renderCodeApi`, the `RunGraphNodeOut` family, and `extractCodeBlock` (dead after the node's deletion), with their test and example. `assertAuthoredCode` stays exported from `./graph` (sourced from `runtime/authored-code`); its module doc no longer names the removed node. The graph engine's `supervisorKind` does not accept `resolveSupervisorTools` yet — `runGraph` forwards it to the root supervisor as a top-level option, but a node-kind config that throws would be worse than an honest gap.

## 0.170.0

### Code mode, mapped to what the ecosystem means by it

An audit of 0.169.0 against the term's mainstream usage (Cloudflare's Code Mode, Anthropic's "code execution with MCP", the CodeAct paper) found the release conflating two different things, and the repo missing the one that matters most here.

**The mainstream meaning is a tools-presentation change for an agent that already executes code**: project the granted tools as a typed code API, let the agent write programs against it, keep intermediates out of the context window. For a harness agent that capability is native — the integration is KNOWLEDGE, and per this repo's own doctrine ("you change an agent's behavior by changing its PROFILE") it ships as a skill. **`skills/codemode/SKILL.md` is new**: batch judgment-free tool stretches into one program, hold intermediates in files, return only the summary, and never script against the coordination verbs (that bypasses the pool and the journal). It is the sixth skill, beside `supervise`, `agent-graphs` and `loop-writer`.

**`codemodeKind` is the OTHER arm — CodeAct — and now says so.** Its `model` effect is a one-shot `complete()`, so it is router-only by construction; 0.169.0 never stated that, and its header implied it was "code mode for agent-runtime" generally. The rewritten header names the lineage, names the one genuinely novel property (per-operation spend metering into the kernel settlement — every pre-existing tool-execute seam returns a bare string), and points harness agents at the skill.

**The duplicate lint is gone.** 0.169.0's `assertAuthoredCode` bragged it "generalized" `assertStrategyContract` while leaving the original in place — two identical banned-construct tables that could drift. `src/runtime/authored-code.ts` is now the single copy; `assertStrategyContract` delegates to it (same refusal messages; marginally looser on purpose: any import FORM of the kernel module passes, since the lint gates which module, not the syntax) and `./graph` re-exports are unchanged.

Also filed from the same audit: #1000 — the new engine's analyzes edges deliver only the literal `trace of <node>: <hash>` string, so no engine node can read trace content today, where the old coordination layer rehydrates a full `TraceAnalysisStore` for lens analysts and inlines span JSON for agent analysts.

## 0.169.0

### `codemode`: a node whose action space is code, not tool calls

An `agent` node acts one JSON tool call per turn, so N steps cost N model round trips and every tool's schema sits in context. A `codemode` node asks the model once for a program written against the operations that node grants, then runs it: loops and branches happen inside the program and only the answer returns. examples/engine/codemode.ts (since removed) runs one job both ways over the same operations table — **1 model turn against 8**, same 7 operation calls, same answer.

The runtime already did this once, hard-wired: `strategy-author.ts` has an LLM write an optimization strategy against a fixed contract, lints it, imports it, and runs it — safe because the authored body composes `shot()`/`critique()` and therefore spends through the Supervisor's pool. `codemodeKind()` generalizes that, and the three properties it keeps are exactly the ones a prompt-and-skill version cannot have:

- **The API is projected from the grant.** `renderCodeApi` generates what the model is shown from the same `operations` table the runner binds, so a documented-but-ungranted call cannot exist and a granted-but-undocumented one cannot hide.
- **The host owns the execution boundary.** The kind declares a `codeRunner` effect and executes nothing itself; the engine refuses before spending when the host supplied none. `inlineCodeRunner()` is offered for development and documented as what it is — `assertAuthoredCode` is a LINT, not a sandbox, and in-process code reaches whatever the process reaches.
- **Accounting passes through the kernel.** The node is an ordinary `Executor` under `Scope.spawn`; each operation reports its spend and the node totals it into the settlement. A test asserts this off the journal, not the return value: 100 input tokens from the one model call plus 1 from each of three metered operation calls arrive as `103` in the kernel's `settled` record.

`assertAuthoredCode(code, { allowedImports })` is the strategy-author contract check, generalized and exported: same banned constructs (`require`, dynamic `import`, `eval`, `new Function`, `process`, `globalThis`, `fetch`, node builtins), with the allowed-import list now a parameter instead of one hardcoded specifier.

## 0.168.0

### The first example authored against the ENGINE, and the wart it found

examples/engine/review-loop.ts (since removed) is a PR review as an engine graph: a `build` node, three auditors fanned out on `data` edges, a `verdict` node joined `all` over them, and a guarded rebuild edge back to `build` capped at three traversals. Round 1 ships a hardcoded secret and security rejects it; round 2 leaves a bare `any` and style rejects it; round 3 is clean and ships. Every node is a `script` kind, so it runs offline, deterministically, with no credentials: `pnpm tsx examples/engine/review-loop.ts`.

It exists because until now nothing outside the engine's own tests authored an engine graph, and "it works" was a claim with no user. It exercises fan-out, `join: 'all'`, guards on both arms of the same output, a bounded cycle, one pure edge projection, and the terminal finalizer — in one run. tests/examples/engine-review-loop.test.ts (since removed) pins all of it, including the arm a successful run cannot show: a build that never satisfies its reviewers is ended by the edge cap with `GraphEdgeCapError`, not left to spin.

**A second wart, same source:** `createGraphEngine({ coreKinds: [...] })` would not accept an array of differently-configured kinds. `NodeKind<Config>` puts `Config` in a parameter position, so it is contravariant and a heterogeneous set is not assignable to `ReadonlyArray<NodeKind<unknown>>` — every consumer composing a kind set needed a cast, which the example needed on its first line. `AnyNodeKind` now carries that cost once, inside the engine, where a registry is heterogeneous by definition and each kind validates its own config through `validateConfig` anyway.

**What writing it found first:** `GraphRunResult.settles` was grouped by node, not chronological, because `materializeSettles` flat-mapped over the node map. Any consumer reading a run in order — which is the obvious thing to do — got a wrong answer, and the example's join-ordering assertion caught it on first run. `GraphNodeSettle` now carries a run-wide `seq` assigned by the fold (so replay reproduces the same order) and `settles` is sorted by it. That is a behaviour change for anyone who depended on the grouping, which is why it is a minor.

## 0.167.0

### Correction: `runGraph` did NOT run on the engine, and now it honestly doesn't

0.166.0's entry said "`runGraph` runs on the engine". An audit says that was false in the way that matters. The preset scheduled exactly **one** node whose executor called `superviseAgentGraph` — the entire pre-engine implementation — while every worker node was marked `entry: false` and never scheduled. Execution was 100% the old path. What the wrapper did add was real: a second journal tree (`<runId>:engine`), a second budget pool over the same budget, a second `Scope`, and a capture cell to smuggle a typed error back out through the JSON admission boundary. A layer that moves no behaviour is a second source of truth, so it is deleted.

**`runGraph` calls `superviseAgentGraph` directly again**, as it did before 0.166.0. Its signature, options, result, refusal timing and journal tree are unchanged — the 58-case `tests/kernel/graph.test.ts` still passes unchanged, now for the honest reason that the code path is the one those tests were written against. `graphFromRunGraph(graph, options)` remains, and is what #975 actually asked for: a **pure compiler** that lowers an `AgentGraph` into an engine graph so a consumer can inspect it, diff it, and author natively from there. tests/graph/preset-run-graph.test.ts (since removed) pins what it emits and proves `compileGraph` accepts the result. `preset-run-graph.ts` goes 267 → 82 lines; `RunGraphBody`, `RunGraphCapture`, `RunGraphNodeConfig`, `RunGraphNodeOut`, `runGraphKind`, `runGraphEngine` and `runGraphThroughEngine` are gone with the wrapper.

### `subgraph` runs: the engine nests

0.162.0 shipped `subgraph` as one of "the four core kinds" while its `run` threw `cannot run yet — the scheduler … lands in agent-runtime#980`. #980 shipped in 0.163.0 and the message was never updated, so the engine has been claiming four kinds and executing three.

A subgraph node now runs its inner graph as a full engine run on the SAME kinds and effects, with its own scope, pool and journal tree under a derived run id, and hands the inner result up as its output. `NodeKind.run` gains an optional `host: GraphHost` that the scheduler supplies — the contract a nesting kind needs, declared in `kind.ts` so the contract module stays dependency-free. A subgraph constructed outside a scheduler refuses by name instead of pretending.

### The model-fired edge, finally tested

`delegates` was declared MODEL-fired in 0.166.0 with no test exercising it through the scheduler; only `data` edges were covered. tests/graph/scheduler.test.ts (since removed) now proves it: a delegation target is not an entry, is not a terminal, never runs on its own, and produces no ledger row, because only its supervisor may spawn it.

## 0.166.1

### The `agent-eval` peer range admits 0.170.0

`peerDependencies["@tangle-network/agent-eval"]` was `>=0.163.2 <0.164.0`, a range only one published version satisfies. agent-eval published 0.170.0, so a consumer that asked for the latest of both packages got an unsatisfiable set, and a consumer that resolved it stayed on 0.163.2. The range is now `>=0.163.2 <0.171.0`, and the workspace catalog resolves to 0.170.0 so CI builds and tests against it.

The ceiling was stale, not protective. agent-eval 0.170.0 removes six exports against 0.163.2, all from `@tangle-network/agent-eval/analyst`: `createJudgeAdapter`, `createRunCriticAdapter`, `createVerifierAdapter`, and their option types `JudgeAdapterOpts`, `RunCriticAdapterOpts` and `VerifierAdapterOpts`. This runtime imports none of them. Of the 241 distinct symbols it imports across 11 agent-eval entry points, 0.170.0 supplies all 241.

**What a consumer must do differently:** nothing. A consumer that pinned agent-eval to 0.163.2 to satisfy this peer can move to 0.170.0. One caveat outside this package: `@tangle-network/agent-knowledge@10.7.0`, a direct dependency here, still declares `>=0.163.2 <0.164.0`, so installing agent-eval 0.170.0 reports an unmet peer for agent-knowledge until that package publishes a widened range. The unmet peer is a warning, not an install failure, and no agent-knowledge code path here reads a removed symbol.

## 0.166.0

### `runGraph` runs on the engine (`@tangle-network/agent-runtime/graph`)

Engine build 4/4 (#982), and the migration decided in #975. **A `runGraph` caller changes nothing**: same signature, same `RunGraphOptions`, same `GraphResult`, same refusal timing, same journal tree under the same `runId`. `tests/kernel/graph.test.ts` — the 58-case compatibility bar — passes unchanged, as do the topology examples.

What changed underneath: `graphFromRunGraph(graph, options, run)` compiles an `AgentGraph` into an engine graph — one supervisor root carrying the graph, one pinned `agent` node per worker, the authored `delegates`/`analyzes` edges — and `runGraph` runs that. A `runGraph` graph is therefore a first-class engine graph now: compiled, type-checked, inspectable, and composable with `data` edges and `script` nodes. The root node's body is `superviseAgentGraph`, the same function `runGraph` always called, so every property #967 measured as load-bearing — the edge ledger, `maxTraversals` + `GraphEdgeCapError`, `continuity`, directives as registry data, node pinning — is preserved by construction rather than re-implemented.

Four contracts sharpened by making the preset work, each useful on its own:

- **`delegates` is the MODEL-fired edge kind** (#971). Its target is spawned by the source supervisor through the coordination protocol, with the pin and the directive applied inside the kernel's authorized path — the scheduler judges nothing and releases nothing for it. `data` and `analyzes` are engine-fired. `isEngineFired(edge)` names the distinction; a node reached only by delegation is never entered by the scheduler and is never one of its terminals.
- **`EngineGraphNode.entry`** forces a node out of (or into) the run's entry set, and **the declared `spec.root` is always an entry** — an edge feeding back into the root (a findings route to the driver, a cycle's closing edge) no longer means the graph cannot start.
- **`maxTraversals: 0` is legal**: an edge closed from the start, refused on its first consumption and ledgered `unpropagated`. The engine previously demanded a positive integer while `runGraph` accepted zero.
- **`assertRunGraphAuthoring`** is the authoring contract as one exported function, so a malformed graph still throws SYNCHRONOUSLY from `runGraph` even though execution now sits behind the engine's promise.

### The scheduler is six modules, not one file

src/runtime/graph/scheduler.ts (since removed) was 1,180 lines and is now 791, with the parts that other code needs lifted out and reusable: `admit.ts` (edge payload admission), `ledger.ts` (the edge ledger), `join.ts` (the pure join rule), `suspension.ts` (the suspension vocabulary and token minting), `run-context.ts` (the journal/pool/scope bootstrap and the restart recipe), and `result.ts` (settle rehydration, the finalizer reduce, and no-winner classification). No behaviour changed; the preset consumes several of them directly.

### `claude-code` gets the model flag its CLI actually accepts

`HARNESS_INVOCATIONS['claude-code'].modelArgs` emitted `-m <model>`.
Claude Code removed that short form.
Measured on 2.1.239:

```
$ claude -p "hi" -m sonnet ; echo "exit=$?"
error: unknown option '-m'
exit=1
$ claude --help | grep -- --model
  --model <model>                       Model for the current session. Provide
```

Every delegation that carried an authored model therefore exited 1 before it read the prompt, and the run surfaced as an empty patch rather than as a bad flag.
A profile with no model was unaffected, which is why the suite stayed green: the flag is only emitted when `profile.model.default` is set.

The row now emits `--model`, the spelling the `pi` row already used.
The long form is the safe value across the table: `codex` 0.142.5 (`-m, --model <MODEL>`) and `opencode` 1.18.21 (`-m, --model`) accept both, while `claude-code` and `pi` accept only `--model`.
`codex` and `opencode` keep `-m`, which is measured working, so only the broken value changed.
The two remaining `-m` literals in `local-harness.ts` sit inside Codex-only functions and stay correct.

**What a consumer must do differently:** nothing, unless you asserted the exact argv of a `claude-code` invocation that carries a model, or passed a hand-built `invocation.args` using `-m` to `runLocalHarness` with `harness: 'claude-code'`.
Both must now spell it `--model`.

### A multi-turn bridge session survives its own token counters (`bridgeExecutor`)

cli-bridge's pi backend writes per-turn traffic and token counters into the profile-materialization receipt under `inference.observation` (`requests`, `generationRequests`, `usageReceipts`, and the `usage` token totals).
The bridge executor compared whole receipts across session turns with `JSON.stringify`, so two honest receipts from one session were never byte-equal: **every multi-turn pi worker died at the end of turn 2** with `bridgeExecutor: profile materialization changed across session turns`.
Measured on the live pair from worker `mitten` s0 (2026-08-22), the two receipts differ ONLY in that block — `requests` 34 vs 9, `usage.inputTokens` 1,313,406 vs 553,971 — while every identity field is equal.

The cross-turn comparison now removes `inference.observation`, and only that block, from both sides.
Everything that states identity is still compared: `schema`, `effectiveProfileDigest`, `harness`, `provider`, `model`, `reasoningEffort`, `workspacePlanDigest`, `files`, `unsupported`, and the stable inference identity (`effectiveEndpoint`, `apiMode`, `transport`, `appliedMaxTokens`).
A bridge that moves its model transport mid-session is refused exactly as before.
The within-run replay comparison is unchanged: a replayed event carries the recorded receipt, so it stays byte-compared.

## 0.165.0

### Kill it anywhere: journal fold, replay, suspensions (`@tangle-network/agent-runtime/graph`)

Engine build 3/4 (#981). The scheduler's state is now a pure function of the journal — fold, never checkpoint (#974). Every scheduling decision is journaled BEFORE its effect is visible (blob-then-journal where a ref is minted), then applied to live state through the SAME reducer (`applyGraphFoldEvent`) a restart replays the journal through. The bar, held by tests/graph/replay.test.ts (since removed): kill a file-journaled run at EVERY journal boundary — kernel events included — restart with the same journal, and zero settled nodes re-execute while an all-pure graph reproduces its result byte-identically.

- **Three fold events** join the journal union: `node-inputs-resolved` (the exact envelope one instance was given, pinned by `inputRef` before it spawns — `onCrash: 'restart'` re-runs from this, never through a transform someone has since changed), `edge-verdict` (what the scheduler DECIDED about one edge; `edge` stays delivery observability with its own ledger), and `join-state` (one release: which edges produced it, which in-flight edges the wave consumed-once). The planned `guard-decision` event is NOT needed: every guard is pure over journaled inputs, so the fold re-evaluates nothing and trusts only journaled verdicts. Kernel replay skips all three, exactly as it skips `edge`.
- **Idempotent recovery.** Each edge folds `judgedSourceSettles` — bumped by a verdict or an absorption — so a kill between a settle and its verdicts re-judges only the unaccounted edges, and an absorbed completion is never re-fired. A kill between a suspension's kernel settle and its `waiting` event is finished on recovery, never propagated as data.
- **Suspensions (#976).** A kind's executor returns `suspended({ onExpire, expiresInMs, default })` to park its node as a `waiting`/`woken` pair — the kernel's existing durable wait, extended with a `token` `WaitSpec` arm and `woken.by: 'expired'`. Tokens are engine-minted and content-addressed (recomputable from the journal; no token table). `createGraphRun` returns a handle: `resume(token, payload)` lands as `woken{by:'fired'}` blob-then-journal; `expire(token)` follows the suspension's `onExpire`. Offline, a fully-parked run returns `{ kind: 'suspended', tokens }` — a resumable artifact, not a hang — an `onExpire: 'default'` suspension auto-resolves, and a restart after the deadline transitions `fail`/`default` by the engine's own clock.
- **Restart is the kernel's own resume.** The engine journals a root anchor exactly like the supervisor, rebuilds the pool with committed spend and uncertain in-doubt reservations (`sumMeasuredSpendFromEvents`/`uncertainSpawnBudgets`, now exported), and hands `createScope` the same `resumeFrom` maxima the kernel supervisor uses, so a fresh spawn never reuses a journaled `seq`. Engine `woken` ordinals live in a reserved high band above the kernel's cursor counter.
## 0.164.0

### `pi` is a local harness, `opencode` gets its permission bypass, and reproducible Codex runs on darwin

Three capabilities the types advertised and the code refused.

`pi` was already a `HarnessType` with a system-prompt projection row, but it was excluded from `LocalHarness` and had no `HARNESS_INVOCATIONS` entry, so `AgentProfile.harness: 'pi'` failed at the executor. It is now one row like any other harness: `--print` for non-interactive, `--model` (not `-m`) for selection, `--thinking` for effort, and `--approve` as its permission bypass.

`opencode` declared no `permissionBypassArgs`, on the stated premise that `opencode run` has no approval gate. It does — `--auto`. Without it an unattended worktree run denies writes outside the working directory and reports "The user rejected permission", which reads as an agent that gave up rather than one that was never granted rights. Measured: three worktree runs of a policy-authoring loop produced three empty patches for exactly this reason.

`codexReproducible` refused every non-Linux host, though `@openai/codex` vendors darwin-arm64 and darwin-x64 builds. The vendor check also only understood static ELF, so a Mach-O binary could not have passed even with the gate removed. Target resolution is now a per-host table and the check reads the format the host vendors. On macOS the local-harness suite goes 33/48 to 48/48. Linux behaviour is unchanged: same triples, same static-ELF requirement, same argv.

**What a consumer must do differently:** nothing, unless you were relying on `opencode` running without `--auto` under `dangerouslySkipPermissions`, or on `codexReproducible` throwing on darwin. Both now do the thing they claimed to do.

## 0.163.0

### The graph runs: a scheduler over guarded, typed edges (`@tangle-network/agent-runtime/graph`)

Engine build 2/4 (#980). Build 1 gave a graph its vocabulary; this release makes a graph RUN. `compileGraph` lowers an authored `EngineGraphSpec` against an engine's kind registry, and `runEngineGraph` schedules it by hosting every node instance on one kernel `Scope` — the pool, the journal, the blob store and cancellation stay the kernel's; the scheduler owns only what a graph adds.

- **One predicate tree, one projection.** Every guard — on any edge kind — is the same bounded `all`/`any`/`not` tree over `{ path, op, value }` leaves (ten operators, no regex, 40-node/6-deep caps), adopted from ADC so a comparison can never mean two things on two surfaces. A `data` edge may carry exactly ONE pure projection (`path`/`pick`/`map`/`filter`/`first`/`last`/`count`); anything richer is a script NODE, journaled and typed.
- **Three edge kinds over typed ports.** `delegates` (directive appended to the target's task), `analyzes` (the source's `trace` into an oracle), `data` (port→port, engine-resolved, structurally type-checked at compile). Node-level `ports` merge over the kind's, so a script node declares its own surface. The compiler refuses before any spend: an unknown kind, a missing port, a schema that cannot fit, a `delegates`/`data` edge into an `oracle` node, a graph none of whose terminals carries a completion check.
- **ADC's join semantics, adopted whole.** `all | any | any_failed | all_done` decide release; an edge settles satisfied/dead/failed per its source's LATEST completion; a release consumes the wave (settled edges re-arm; an edge with an in-flight completion is consumed-once, so an OR-diamond's second completer never double-fires).
- **Two cycle bounds with distinct meaning (#973).** Per-edge `maxTraversals` refuses the consumption, ledgers `unpropagated`, and a run it leaves winnerless throws `GraphEdgeCapError`; per-node `maxVisits` (default 25, cap 100) fails the run `cycle-budget-exceeded`. The pool stays the real bound: a spawn that cannot reserve parks and retries after the next settle, never overcommits.
- **Terminals, honestly.** The result carries EVERY terminal settlement; the kernel's finalizer seam (`bestDelivered` default, `collectDelivered`, or custom) reduces them to `out`. A guarded route that can never fire marks its downstream `unreachable`, and a run whose terminal is among them ends `no-winner/unreachable-terminal` — the honest reason, not a stall.

The journal's `edge` event gains an additive `data` arm (`directive` optional, `port` recorded); replay skips edge events as before.

## 0.162.0

### A graph engine core: node kinds, registries, host effects (`@tangle-network/agent-runtime/graph`)

`runGraph` is a prompt brief over one supervisor, not a graph: the model decides whether an edge is taken, every node is an agent, and nothing in it can be a script, a judge over traces, or a nested graph (#966). This release lands the first quarter of the runtime-native engine that replaces that framing — the vocabulary a graph is built from, as data the kernel can host and a consumer can extend by registering, never by forking (#979):

- **`NodeKind`** — a declarative record: `id`/`version`, `validateConfig` (by name, no zod), typed `inputs`/`outputs` ports, declared `effects`, `onCrash` (`restart` | `resume`), `budget` (`metered` | `exempt`), and `run({ config, profile, inputs, effects })` returning the `Agent` the kernel's `Scope` spawns. `validateNodeKind` refuses implicit `out`/`trace` output ports, duplicate ports and unknown policies, naming the kind; `narrowEffects` hands a kind exactly the effects it declared, frozen, and refuses before the node runs when the host lacks one, listing what the host has.
- **`Registry<T>`** — enumerable, per-instance, refuses an unknown handle by listing what is registered; handles print as `<id>/v<n>`. Node kinds and host effects both live in one, so a host's `integration.invoke` sits beside the core kinds with no tier.
- **Four core kinds** — `agent` (wraps `workerFromBackend`), `supervisor` (wraps `supervisorAgent`), `script` (caller code over resolved inputs; `pure` scripts are budget-exempt and content-addressed; a metered script that reports no spend settles UNKNOWN, never free) and `subgraph` (validates and registers; running it waits for the scheduler, #980). `createGraphEngine({ coreKinds, kinds, effects })` seeds one registry with them and reports `missingEffects()` so a host learns what it owes before the first node runs. The engine source names no host-only kind — a test greps for it.

One kernel intake change makes a code leaf honest. `scope.spawn` required every `AgentSpec.profile` to select a harness and a concrete model, including a spec carrying a verbatim `executor` — which receives only the task and a signal, so nothing could fill it from ambient config anyway. A graph script runs no model; forcing it to claim one would have put a lie in the journal's identity. **A verbatim `executor` now needs a parsed profile, not an executable one**; the profile still digests into the node identity, and the script kind adds `execution.correlation.nodeKind` (`script/v1`) so two kinds sharing a node name never share an identity. Factories, harnesses and the router keep the full requirement, and the executor registry follows the same line.

A second kernel fix surfaced by the engine's budget contract: an executor whose terminal artifact carried no `Spend` crashed the child with a raw `TypeError` and **leaked its reservation** — the reconcile ran on the undefined spend and failed, so the tokens stayed reserved for the life of the run. `scope.spawn` now refuses such an artifact by name (`executor settled without a Spend`) before it can replace the live spend; the child goes down, its reservation reconciles on what was proven (the stream total, else zero), and the pool is sealed unknown exactly as on any crash. A metered node kind that forgets to report is therefore an engine error, never a free node.

## 0.161.0

### A graph node can be a supervisor

`runGraph` pinned node profiles inside `makeWorkerAgent`, and `supervise()` consults that seam **only after** it has decided whether a child is a leaf or a nested supervisor — from the profile the DRIVER wrote, which under a graph is always `{ name: '<node id>' }` with no metadata. So every node ran as a leaf no matter what its canonical profile declared, silently; a node declared `role: 'driver'` was never a supervisor (#965). Worse, supplying `makeWorkerAgent` skipped the kernel's entire authorized recursive path: no `profileSecurity`, no `authorizeSpawn`, no `isDriverProfile`, no nesting.

Pinning now lives in `authorizeSpawn`, which runs BEFORE that decision and substitutes the canonical node profile. The kernel then classifies the pinned profile: a `role: 'driver'` node becomes a real nested supervisor carrying its own prompt and model; a caller's `authorizeSpawn` sees the canonical profile (directive appended), never the driver's stub; and graph authority composes with the caller's exactly as `hooks` and `authorizeMessage` already do.

Two kernel additions make that possible and are useful on their own:

- **`SuperviseOptions.makeLeafAgent`** — override ONLY how an authorized LEAF executes, keeping profile security, spawn authorization, recursive-driver selection and nested supervisors in force. `makeWorkerAgent` still replaces the whole path for callers that want that; the two are refused together. Offline tests and pinning layers should use `makeLeafAgent`.
- **`SuperviseOptions.rootDriverFromBackend`** — `false` stops an external-harness root defaulting onto `backend` when `driverBackend` is absent. `runGraph` sets it, because a graph's `backend` places WORKER nodes only; the root driver stays an explicit choice, as before.

`authorizeSpawn`'s input now also carries `analyst` (set only by the runtime's analyst-on-settle hook) and `continuity` (the effective spawn mode), so a pinning authority can admit an analyst node and ledger how a hop continued.

**Breaking for `runGraph` callers:** `RunGraphOptions.makeWorkerAgent` is renamed `makeLeafAgent` — same shape, now slotted inside the kernel's authorized path. A graph with no `authorizeMessage` now passes steer/answer instructions through unchanged instead of having no message authority; only a caller filter can strip.

## 0.160.0

### A graph now honors every supervise option it does not own

`RunGraphOptions` restated a hand-picked subset of `SuperviseOptions`, and the hand lost: **25 of 49 keys never reached `supervise()` from a graph.** Each absence was found the same way — by losing a run. `resolveSupervisorTools` was one (a declared graph's root mounted no product tools, so five claims never reached the ledger); `childSettleGraceMs` and `driverRetry` were two more, and a transient root-driver failure tore down children that had **already computed the deliverable** (#963).

Every `SuperviseOptions` key is now classified into exactly one of four lists, and a compile-time check fails — **naming the key** — when a new option belongs to none of them. Adding an option to `supervise()` can no longer omit it from graphs silently; the omission has to be a decision someone writes down.

`RunGraphOptions` extends the forwarded set, so those members inherit their type *and* their documentation from `SuperviseOptions`. Newly reachable from a graph, among others: `childSettleGraceMs`, `driverRetry`, `onDriverAttempt`, `runDir`, `finalizer`, `stopRule`, `onProgressStop`, `probes`, `extraTools`, `executeExtraTool`, `authorizeSpawn`, `profileSecurity`, `coordination`, `peerMail`, `compaction`, `maxDepth`, `rootHandle`, `execution`, `resolveDeliverable`, `isDriverProfile`, `driveHarness`, `resolveDriveHarness`, `driveHarnessMaterialization`.

Two keys are deliberately not forwarded, and now say so in code rather than by omission:

- `backend` — a graph's `backend` places WORKER nodes and already became the worker seam, so the root driver stays an explicit `driverBackend` choice.
- `registry` — a NAME COLLISION, not a policy. `RunGraphOptions.registry` is the directive `PromptRegistry`; `SuperviseOptions.registry` is the `SuperviseRegistry` name→value table. Two types, one name; the graph's wins. Giving the supervise one a graph channel means renaming a public option.

No behavior changes for a caller who set nothing new.

## 0.159.0

### A tool-carrying model call no longer answers tool-free

`profileChatClient` and `profileOptimizerModelCall` forwarded only `req.messages` into the turn. A `ChatRequest` carrying `tools` reached the provider without them and came back with ordinary prose — indistinguishable, to the caller, from a model that chose not to call a tool. That is contaminated evidence on the one path agent-eval names Runtime as the owner of.

`tools` now reach the wire through the router seam, and the model's calls come back on `ChatResponse.toolCalls` in the canonical `{ id, name, argumentsJson }` shape. The OpenAI stop cause `tool_calls` is normalized to the canonical `tool_use`.

Three refusals, all before any transport runs, because a dropped tool must never look like an answer:

- A backend without a router seam cannot pass tools; a tool-carrying request names the backend and fails.
- `toolChoice` reaches the wire only from `AgentProfile.model.metadata.toolChoice`, so a request may restate that policy and never change it. A differing value is refused and the error names both sides.
- `toolChoice` with no `tools` is refused: the policy is meaningful only with tools.

Unchanged, and worth stating: `routerInlineExecutor` still requires `AgentProfile.tools` to enable every supplied schema by name, so a caller cannot smuggle a tool past the profile. A tool-carrying request restates what the profile already allows.

This is pass-through, not a tool loop. The caller executes the tools; Runtime owns the exact paid call.

## 0.158.0

### A declared graph can mount the product tools `supervise()` mounts

`RunGraphOptions` accepts `resolveSupervisorTools` and forwards it to the root's `supervise()` verbatim. Without it a graph root mounted only the coordination MCP, so a run whose lead was supposed to reach a product tool found nothing and wrote its output somewhere no ledger could grade — measured on a live declared-graph run where five claims landed inline in a findings file and zero reached the claim ledger.

The field's type is `SuperviseOptions['resolveSupervisorTools']`, so the graph option cannot drift from the option it forwards. Omit it and nothing changes: coordination verbs only.

## 0.157.0

### The bridge reasoning check refused runs it should have admitted

`bridgeExecutor` compared the effort a cli-bridge materialization receipt reports as `applied` against a private copy of the bridge's own mapping, and the copy was stale. It expected codex to apply `minimal` for `none` and `high` for both `xhigh` and `ultracode`; cli-bridge 0.3.0 applies `none`, `xhigh` and `ultra`. A mismatch throws `ValidationError`, so **three of the seven rungs refused a legitimate codex run**. The same switch's default arm asserted the canonical rung for eleven further harnesses, none of which plumbs a thinking flag, so their receipts carried `applied: null` and those runs were refused too.

The map now has one owner: `nativeReasoningControl` in `@tangle-network/agent-interface` 1.6.0, which the cli-bridge argv builders read as well. Interface moves to `^1.6.0` — a consumer that pins it itself must move it with this package.

### An in-process worker is no longer recorded as a sandbox sibling

`LoopSandboxPlacement.kind` and `LoopIterationDispatchPayload.placement` now carry `'in-process'`, and `PlacementInfo` maps it to its existing `'local'` kind. A consumer that switches exhaustively over either union must add the arm. In exchange, a cost or latency breakdown split by placement stops counting every local worktree-CLI iteration in the sandbox bucket.

### One word for a failed projection row

`PursuitRunStatus` and `PursuitNodeStatus` are replaced by one `PursuitStatus = 'running' | 'done' | 'down'`. They disagreed on the word for a failure in the same file, so a consumer joining run rows to node rows on `status` reported two failure populations where there is one. Read `PursuitStatus` and expect `down` on both.

### `improve()` can no longer produce a surface a proposal cannot name

`ImproveSurface` is now `Exclude<AgentImprovementSurface, 'knowledge'>`, and Interface 1.6.0 adds `rollout-policy` to the proposal vocabulary. A rollout-policy improvement can now reach a review or a gate. A consumer switching exhaustively over `AgentImprovementSurface` must add that arm.

### Removed

`Restart` and `SpawnOpts.restart` are gone. The supervisor never read the option, and the retry story already has an owner: a keyed spawn is idempotent per key, and a key whose prior attempt settled `down` spawns fresh and says so. A caller passing `restart` should use `key`.

`restartCount` is gone from the `down` settlement and from `PursuitNodeProjection`. Nothing could increment it, and replay overwrote whatever a journal carried with `0`.

`CoderReview.recommendation` is gone. Selection reads `approved` and `readiness`; a reviewer that wants a caller to read something puts it in `notes`.

`UsageClass` is gone. `UsageSplit` carries the same idea as two named number fields.

`DeliveryBinding`'s `memory-store` arm narrows `provision` to `'sqlite'`. Nothing provisioned the other two, and the whole arm is still refused at resolve time until it clears the E3 admission bar.

## 0.156.0

### Two MCP tool vocabularies now match what the tools accept

`delegation_history` filtered on `profile` and admitted `coder` and `researcher` in three copies — the agent-facing description, the JSON-Schema `enum`, and the runtime validator. The only tool in this package that submits a delegation record is `delegate_ui_audit`, and it submits `ui-auditor`. So an agent asking for its UI-audit history got a `TypeError`, and the two profiles it was allowed to ask for were written by nothing but tests.

`delegationProfiles` is now the one list. The description, the schema and the validator all read it, so a profile added there cannot be one a tool refuses, and the validator's message names the accepted set. `DelegationProfile` derives from the same list and keeps the same three members.

`QuestionDecision`'s escalate arm declared `to: 'parent' | 'user' | string`, which collapses to `string`, while `answer_question`'s schema and handler accepted exactly two targets. Any other value fell through to `answer_question: provide answer, deferReason, or escalateTo`, an error naming the wrong cause. The type narrows to the two the tool accepts, from the same list the schema reads, and a present-but-unaccepted `escalateTo` is refused with a message naming the value.

`delegationProfiles`, `questionEscalationTargets` and `QuestionEscalationTarget` are exported from `./mcp`: a consumer building a profile filter or an escalation control reads the list rather than restating it.

## 0.155.0

### The tool-part decoder registry is keyed by the harness names that arrive

`toolPartDecoders` held an entry under `kimi`. Nothing can produce that name: every in-repo caller reaches `decodeToolPart` through `SteerableSandboxSession.harness`, which is `BackendType`, and the harness kimi is served under is `kimi-code`. The entry was also wrong about the wire — it named the OpenAI decoder, while kimi-code streams an Anthropic `tool_use` content block AND a top-level OpenAI `tool_calls` entry on one session, so binding it to either decoder alone drops half of a worker's tool calls with no error.

Nothing was lost in practice, because an unknown harness falls through to the try-all path, which reaches both decoders. The defect was a trap: correcting the key to `kimi-code` while keeping the decoder it named would have made the specific adapter win and silenced the `tool_use` half.

The registry is now typed `Partial<Record<HarnessType, ToolPartDecoder>>`, so a key no caller can produce does not compile, and `kimi-code` maps to a decoder that reads both shapes. The three keys that were never harness names — `anthropic`, `openai`, `router` — are gone; a part carrying any of those wire shapes decodes identically through the try-all path.

`decodeToolPart`'s `harness` parameter and `sandboxSessionTraceSource`'s `harness` option narrow from `string` to `HarnessType`. A caller passing a harness this package does not register should omit the argument, which is what the try-all path is for.

## 0.154.0

### A promotion may not call a candidate cheaper on dollars nobody measured

`BenchmarkCell` carries `usd` and `usdKnown` as required siblings. `promotionGate` read `usd` from both arms and never read `usdKnown`, while non-inferiority mode promotes on a significant paired cost saving. A candidate whose dollars were a catalog estimate or an unreported floor could therefore be promoted for being cheaper than a receipted incumbent.

`Spend.usdKnown` states the rule: a false value must not be treated as a measurement when enforcing a dollar-denominated comparison or limit. Promotion on cost savings is that comparison.

`PromotionVerdict.reason` gains `'cost-unknown'`, and the verdict carries `costUnknownTasks` naming the tasks that caused the refusal. A caller that exhaustively switches on `reason` must handle the new member; a caller in `superiority` mode is unaffected, because only non-inferiority mode reads dollars.

## 0.153.2

### Eval 0.163.2 and Knowledge 10.7.0 reach this package

The Eval catalog range moves from `>=0.149.0 <0.150.0` to `>=0.163.2 <0.164.0`, and the Knowledge catalog range from `^8.0.10` to `^10.7.0`. Both were far enough behind to hide shipped work from every consumer of this package: Eval by fourteen minors, Knowledge by two majors.

Eval 0.160.0 removed every Eval-owned paid model transport. This package already owns that role through `profileChatClient` and `profileOptimizerModelCall`, so no runtime code path depended on the removed transports. The one place that still did was `examples/p1-parity`, which passed `apiKey` and `baseUrl` into `runMultishot` as inert placeholders because that function used to resolve them eagerly even when the caller injected both transports. `runMultishot` now takes the caller's transports and nothing else, so both fields are deleted from `MultishotArmBackend` and from the live and offline construction sites. The live arm still reaches its endpoint: `completionsTransport(profile, env.url, env.bearer)` carries the same URL and bearer it always did.

Knowledge 10.0.0 replaced the retrieval-receipt shape and split its verifiers. This package imports none of them — the Knowledge surface it uses is `hashKnowledgeBase`, the improvement-job and activation entry points, and `RagKnowledgeUpdateResult` — so the two majors cross with no source change here.

A consumer that pins `@tangle-network/agent-eval` or `@tangle-network/agent-knowledge` itself must move them together with this package: Eval to `0.163.2` or later within `0.163.x`, and Knowledge to `10.7.0` or later. Knowledge 10.7.0 is the first Knowledge release whose own Eval peer admits 0.163.x, so an older Knowledge beside this package is an unmet peer.

## 0.153.1

### The opencode.json materialization fix reaches this package

`@tangle-network/agent-profile-materialize@0.17.1` owns `opencode.json` as a path it generates and may replace. Before that release, re-applying a workspace plan whose child profile asked for a different combination of prompt files refused the turn, and the child died at zero tokens.

The catalog range moves from `>=0.16.0 <0.17.0` to `>=0.17.1 <0.18.0`. The floor is `0.17.1` because `0.17.0` still refuses.

A consumer that pins `@tangle-network/agent-profile-materialize` itself must move to `0.17.1` or later.

## 0.151.0

### Provider-native child tasks reach the turn stream

Agent Interface 1.4.0 publishes a `child-task` stream event: one observed update of a subagent or delegated task a runner started inside the same run, carrying the provider's stable `childId`, its `parentChildId`, status, times, runner, model, usage, and a `sourceEventId` for replay.

Runtime admits it. `child-task` joins the canonical stream-event vocabulary, so a sandbox- or provider-sourced update is decoded rather than dropped, executors publish it on the progress channel, and `streamAgentTurn` yields it verbatim — a client rebuilds the child tree from provider identity instead of inferring children from tool names, transcript text, or array position.

One dedupe covers every backend kind: a repeated `sourceEventId` is the same update, so a reconnect or replay publishes it once. A provider that cannot report a stable `childId` produces no event at all, because the Interface schema rejects it.

## 0.150.0

### A failed retained dispatch destroys only what that call created

The Interface peer range becomes `^1.4.0`, which is where `AgentEnvironment.creation` (`created` | `replayed`) arrives.

`startRetainedRun` wraps detached dispatch and exact-reference validation in cleanup that reads that receipt: an environment this call provisioned (`creation: 'created'`) is destroyed when dispatch or binding fails, and a `replayed` environment — or one whose creation the provider cannot prove — is kept, because another caller may hold it. A destroy that also fails raises an `AggregateError` carrying the dispatch error and the cleanup error, in that order.

Previously every post-create failure kept the environment, so a failed dispatch could leave one paid cloud environment alive until its external lifetime expired.

## 0.149.0

### Every usage cost states its provenance

The `cost` variant of `UsageEvent` becomes a discriminated union: `usdKnown: true` requires `provenance: 'provider-receipt' | 'billing-receipt'`, and `usdKnown: false` requires `provenance: 'catalog-estimate' | 'uncaptured'`. A cost with no provenance no longer compiles, so a dollar figure can never reach the conserved pool as measured spend without naming the receipt behind it.

Two paths change what they claim:

- The environment-provider executor reported a provider event's `usage.cost` as known dollars. No provider event carries a billing receipt, so both its cost events and its terminal `Spend` now read `usdKnown: false` with `uncaptured` provenance — an observed floor, never measured spend.
- `runBenchmark` recorded a thrown cell as `usd: 0, usdKnown: true, tokensKnown: true`. A cell that threw measured nothing, so both channels are now unknown and a comparison cannot sum them as a free cell.

The CLI Bridge carries the exact receipt kind (`provider-receipt` / `billing-receipt`) from its decode onto the emitted event, and the unreceipted-turn fallback keeps its catalog price labelled as an estimate.

## 0.148.0

### Provider-neutral executor cancellation

`Executor.cancel?(request)` asks a backend to stop and reports what it acknowledged: `status` (`accepted | rejected | already-terminal | unknown`), the run `effect` in the existing `RetainedRunEffect` vocabulary, `observedAt`, a `detail`, and backend `evidence`. `teardown` stays the resource verb and is unchanged.

Per arm:

- Router and the Router tool loop answer `unknown` / `cancel_requested`: the chat-completions API exposes no cancel operation, so the local request is aborted and `detail` says the provider may still bill the completion. A local abort is never presented as acceptance.
- The CLI Bridge posts its run cancel operation and answers from the terminal snapshot: `accepted` / `cancelled` when every live run reached terminal, `already-terminal` / `not_live` when none was live, and `unknown` / `cancel_requested` when the deadline passed first.
- The steerable Sandbox session interrupts the exact box session it holds: `accepted` / `cancelled` when the platform reports the execution cancelled, `already-terminal` / `not_live` when it reports none running.
- The composed Sandbox leaf and the environment-provider stream retain no exact control reference, so both answer `unknown` and say why.

`Scope.cancel(nodeId, request)` delegates to the child executor's operation, or aborts the child locally and answers `unknown` for a runtime that has none.

## 0.146.0

### Separate visible, reasoning, and total completion ceilings

`AgentProfile.model.maxVisibleOutputTokens`, `maxReasoningTokens`, and `maxTotalOutputTokens` (Agent Interface since 0.48.0) are now enforced. Measured through the Tangle Router on 2026-08-10: `glm-5.2` accepted `max_tokens: 8` and still billed 135 completion tokens — 132 reasoning, 3 visible — while `max_completion_tokens: 256` bounded the billed total. One number could not express both.

Per path:

- Router and OpenAI-compatible routes send the visible ceiling as `max_tokens` and the total as `max_completion_tokens`.
- The CLI Bridge carries the total as its single completion cap; a visible-only ceiling is refused there.
- The Sandbox and environment-provider paths expose no completion cap, so any ceiling is refused.
- No route publishes a reasoning-token budget, so `maxReasoningTokens` is refused on every path. `AgentProfile.model.reasoningEffort` remains an intensity dial, not a token bound.

A refusal is a `ConfigError` raised before any paid transport, and every planned execution declaration records `tokenLimits: { requested, applied }`, so the receipt says what was asked for and what was sent.

`AgentProfile.model.metadata.maxTokens` is removed. A profile that still sets it fails with an error naming the three fields that replace it. `superviseSurface` no longer derives a worker's token budget from that field: a per-completion ceiling is not a per-worker budget, so the budget comes from the conserved pool alone.

`profileChatClient` compares a caller's `maxTokens` against the visible ceiling the router path actually sends.

## 0.145.0

### A sandbox settle names its served backend and says what it produced

`SandboxLeafOut` and the steerable Sandbox session artifact carry `servedBackend` — the provider and model the platform reported serving the turn, read from the last `effectiveBackend` the event stream carried. It is absent when the platform reported nothing, and it is never filled from the request.

`content` becomes `string | undefined` and travels with an explicit `output` marker: `{ kind: 'text', bytes }`, `{ kind: 'empty' }`, or `{ kind: 'absent' }`. `empty` means a text-bearing event was observed and carried nothing; `absent` means no text-bearing event was observed at all. The previous `?? ''` collapsed those two into one blob, so a box that produced nothing looked exactly like a box whose answer was lost.

Both ride the executor artifact, so they reach `final.metadata.result` and the supervise settle record.

## 0.144.0

### Live executor output, one tool-call shape, and attested provider executors

`UsageEvent` gains a `progress` kind carrying an `ExecutorProgressEvent` — incremental text, reasoning, tool calls, tool results, and interaction requests.
The CLI Bridge session, the steerable Sandbox session, and the environment-provider executor publish it while a turn runs.
`streamAgentTurn` projects each progress event onto the public `text_delta`, `reasoning_delta`, `tool_call`, `tool_result`, and `interaction` events before the terminal `final`, so a client renders live harness activity without parsing raw backend output.
`collectAgentTurn` keeps those calls on replay.
Accounting is unchanged: only `tokens` and `cost` events meter a budget, and `meterUsageEvent` is now the one place that decides which kinds meter.

Every Runtime-owned executor reports terminal tool calls as `ExecutorToolCall` (`{ id?, name, arguments }`).
The CLI Bridge and the steerable Sandbox session previously published tool names only, and the Router tool loop published a count, so `streamAgentTurn` dropped their calls.
`streamAgentTurn` now refuses an artifact whose `toolCalls` is not that shape instead of silently dropping it.
`ExecutorToolCall` replaces `SandboxExecutorToolCall`, which 0.143.0 introduced one release earlier.
`sandboxProgressEvents` projects one Sandbox event onto the progress vocabulary through the existing event mappers.

`createExecutor({ backend: 'provider' })` now binds Runtime materialization and execution-binding evidence: a planned declaration before `provider.create`, finalized with the environment identity the provider issues.
The provider steering path keeps the Sandbox executor's evidence across its runtime rename.
Exact turn execution therefore accepts every executor `createExecutor` returns.

This is a minor release because `UsageEvent` widens and one public export is renamed.

## 0.143.0

### Sandbox moves to 0.31.0, and its run outcome is the one terminal result

The Sandbox peer range becomes `>=0.31.0 <0.32.0`, and the catalog requires Sandbox `0.31.0`.
Sandbox 0.31.0 publishes `createAgentRunOutcomeTracker` and `AgentRunOutcome` on its `runtime` subpath, and this package now requires them.
The Interface peer range becomes `^1.3.0` because Sandbox 0.31.0 requires Interface `^1.3.0`, so one consumer install resolves one Interface copy.
Bench moves to 0.8.19 with the same dependency cohort.

The round-synchronous leaf (`runAgentRounds`), `openSandboxRun`, the steerable sandbox session, and `streamAgentTurn` observe the complete Sandbox event stream with the public outcome tracker and read the terminal result from it.
A `failed` outcome fails the iteration or turn with the Sandbox error.
A `blocked_on_approval` or `awaiting_*` outcome settles as `blocked`.
A `success` outcome completes, so a recovered tool error no longer fails a completed turn.
The outcome rides `Iteration.sandboxOutcome`, `CollectedAgentTurn.sandboxOutcome`, and the final stream event's `metadata.sandboxOutcome`.
A failed or blocked turn keeps its measured token usage and cost.
`SandboxLeafOut` carries `content`, `toolCalls`, and `outcome` beside the raw `events`, so a consumer does not parse raw Sandbox events a second time; `SandboxExecutorToolCall` names one retained tool call.

`./kernel` drops `assertSandboxEventSucceeded` and `sandboxEventFailure`; the public Sandbox outcome tracker replaces that event-level failure parser.
This is a minor release because two public exports are removed.

## 0.142.3

### Sandbox 0.29 and 0.30 compatibility

The Sandbox peer range becomes `>=0.29.0 <0.31.0` because Sandbox 0.30 is additive.
The development catalog keeps Sandbox 0.30.0 while strict packed installs cover 0.29.0 and 0.30.0.
Bench moves to 0.8.18 with the same dependency cohort.

## 0.142.2

### Sandbox moves to 0.30.0

The Sandbox peer range becomes `>=0.30.0 <0.31.0`.
The development catalog uses the same range and resolves Sandbox 0.30.0.
Bench moves to 0.8.17 with the same dependency cohort.

## 0.142.1

### Retained turns no longer change environment creation identity

Headless and interactive retained runs now add only `retainedIdempotencyKey` to provider environment metadata.
Turn, session, execution, profile, and request identity remain in the durable admission records and dispatch requests that own them.
Providers can therefore reuse one environment across later turns without treating each turn as a conflicting create request.

## 0.142.0

### Eval moves to 0.149.0, Sandbox moves to 0.29.0, and Knowledge moves to 8.0.10

The Eval peer range becomes `>=0.149.0 <0.150.0`, and the catalog requires Eval `0.149.0`.
The Sandbox peer range becomes `>=0.29.0 <0.30.0`, and the catalog requires Sandbox `0.29.0`.
Knowledge moves to `8.0.10`, whose Eval peer range admits Eval `0.149.0`.
Bench moves to `0.8.16` with the same dependency cohort.

## 0.141.1

### Eval moves to 0.148.0, so the peer window moves with it

The Eval peer range becomes `>=0.148.0 <0.149.0`, and the catalog requires Eval `0.148.0`.
Eval 0.148.0 publishes `createEvidenceReceipt`, `verifyEvidenceReceipt`, and `isIndependentEvidence` on the `/experiment` subpath.
A new integration test binds one real recursive pursuit to an Eval evidence receipt through that surface.

Knowledge is a dependency of this package, so its own Eval peer had to admit 0.148.0 first; that is Knowledge 8.0.9, and the catalog floor moves to `^8.0.9`.

This release also carries the Sandbox truth fixes already on main (#896): sandbox workers receive the exact profile model, and an in-band sandbox execution failure fails the stream instead of settling clean. Their five exports (`SandboxServedBackend`, `assertSandboxEventSucceeded`, `assertSandboxServedModel`, `sandboxEventFailure`, `sandboxEventServedBackend`) ship for the first time in this version.

Bench moves to 0.8.15 because its catalog dependency window moves with the release.

## 0.138.1

### Eval moves to 0.146.0, so the peer window moves with it

The Eval peer range becomes `>=0.146.0 <0.147.0`, and the catalog requires Eval `0.146.0` and Knowledge `8.0.6`.

The window is derived, not chosen. `assertPeerMatchesDevelopmentDependency` holds the peer range to the shape the dependency's own versioning earns: a pre-1.0 dependency stops at its next minor, because npm locks a 0.x caret to its minor. Requiring Eval `0.145.21` therefore produced `>=0.145.21 <0.146.0` on its own.

Eval 0.146.0 adds the `multishot/golden` subpath and removes nothing. Diffing the two published type surfaces through the TypeScript checker, across every entry point in the `exports` map, 0.145.21 to 0.146.0 removes no entry point, no top-level export and no interface member, and adds 51 exports. The 20 signature changes are type-precision improvements on values that were `any`.

Knowledge is a dependency of this package, so its own Eval peer had to admit 0.146.0 first; that is Knowledge 8.0.6.

No API changes.

## 0.138.0

### `runTree` leaves the kernel surface; the composition families are now held by a test

`runTree` merges a resumed run's committed nodes into the live tree view.
The supervisor applies it before it returns, so `SupervisedResult.tree` already carries the merged tree and nothing outside this package needed to call it.
Its `run*` name was the real cost: on a surface that also exports `runGraph`, it read as a second graph runtime.

It is now a supervisor internal.
No consumer imported it, verified across 23 first-party repositories and the only published dependent, so no migration is required.
This is a minor release because a public export is removed.

tests/kernel/composition-families.test.ts (since removed) is new, and it holds open the boundary between the two ways this package composes agents.
A combinator such as `pipeline` or `loopUntil` runs under `runPersonified`, which accepts no brain, no router, and no model configuration, so the order is a property of the program.
`runGraph` always routes delegation through a model.
The test runs one two-node graph twice: the worker runs when the scripted brain emits `spawn_agent`, and nothing runs when the same brain declines.
A pipeline stage cannot be skipped that way, so neither entry expresses the other.

The audit behind this release is recorded in `docs/archive/loop-facade-postmortem.md`.
Two of the five entries an earlier ledger listed for consolidation were not public when it listed them.
`runLoop` had already been consolidated onto `runAgentRounds`: it was a deprecated alias, and 0.127.0 deleted it.
`routerToolLoop` is a router-client internal that no barrel exports.
The remaining entries are four families with distinct reasons to exist, and they stay.

## 0.137.0

### The agent-interface peer is a caret range

The peer moves from `>=0.53.0 <0.54.0` to `^1.0.0`.

Interface 1.0.0 publishes the surface of 0.56.0 unchanged and states a compatibility promise: a minor release is additive, a patch release is a fix, and only a major release removes or narrows.
A caret range reads that promise, so a later additive minor no longer needs a release here.

The one-generation window it replaces is why an app could not install this package beside `agent-knowledge` or `sandbox-ui`: those had moved past 0.53 and this had not, and the two ranges were disjoint.

The catalog moves with it, so one interface copy resolves for the whole tree:

| catalog entry | before | after |
| --- | --- | --- |
| `@tangle-network/agent-interface` | 0.53.0 | 1.0.0 |
| `@tangle-network/agent-core` | 0.9.0 | 0.9.4 |
| `@tangle-network/agent-eval` | 0.145.15 | 0.145.21 |
| `@tangle-network/agent-knowledge` | 8.0.1 | 8.0.5 |
| `@tangle-network/agent-profile-materialize` | 0.15.1 | 0.16.0 |
| `@tangle-network/sandbox` | 0.27.0 | 0.27.1 |

The `agent-eval` peer floor moves to `>=0.145.21 <0.146.0` with the catalog.
The `sandbox` peer floor moves to `>=0.27.1 <0.28.0` with the catalog. A consumer holding sandbox 0.27.0 must move to 0.27.1, which is the release that declares the interface caret range.

This is a minor release, not a patch: the interface range narrows, so a consumer still holding an interface below 1.0.0 stays on 0.136.0.

## 0.136.0

### Peer mail: workers can reach a live sibling, bounded and audited

Until now a worker could only be reached by its parent.
The inbox understood two kinds, `steer` and `answer`, both parent-authored, and the only worker-to-worker path fired at settle time through an analyst lens.
Two live workers could not compare results, one could not challenge another's claim, and a blocked worker could not ask the peer that already had the fact.

`CoordinationToolsOptions.peerMail` (and `serveCoordinationMcp({ peerMail })`) turns on a sibling channel.
Each spawn is minted a capability endpoint delivered on `WorkerSpawnContext.peerMailUrl`.
The endpoint serves exactly two tools, `send_mail` and `read_mail`, and speaks as one worker: the sender is bound to the capability and is never a tool argument.
Mount it on a worker the way `coordinationMcpUrl` is mounted on a driver.

- Envelopes are typed, not chat: `ask`, `tell`, `challenge`, `answer`. `tell` and `challenge` must cite evidence refs the receiver can re-check. Mail confers no verification.
- The parent audits but does not relay. Every attempt, delivered or refused, publishes a `mail` `CoordinationEvent` and persists to the coordination side-log as `PriorCoordination.mail`. `stopMailThread` ends one exchange.
- Bounds fail closed with a refusal the sender reads: a per-sender send quota, a per-RECEIVER inbox cap in count and bytes, a reply-depth ceiling, and hard caps on subject and body. Every attempt past the quota check spends one unit, refusals included.

### Authority separation in the worker inbox

- Peer mail renders in its own block, fenced with a per-fold nonce and attributed to its sender. A mixed drain now produces at most two blocks, so a peer message can no longer ride under the `[SUPERVISOR]` batch header.
- A body or subject that speaks as the supervisor is refused at intake (`forged-authority`).
- Peer mail can never be forceful: `interrupt` is written as `false` and the wire field is ignored, so a sibling cannot abort a sibling's in-flight turn.
- Peer mail never blocks a settle. The pre-settle fence now counts `Inbox.pendingAuthority()`, so a sibling cannot hold a finished worker open by keeping mail in flight.
- A supervisor answer now renders as `Answer from your supervisor to your question (id): …`. Every folded line names its sender, so "unattributed" is not a renderable state.
  A consumer asserting on the previous `Answer to your question (id):` wording must update it.

The mail listener is a separate port from the coordination MCP by design.
That server mounts `spawn_agent` / `steer_agent` / `stop` unauthenticated on loopback, so a worker handed its URL could send a real supervisor instruction to a sibling and the peer marking would mean nothing.
The boundary is between agents, not between processes: a worker that can read another worker's environment still holds that worker's capability.

## 0.135.3

- Move the `@tangle-network/agent-interface` peer range to `>=0.53.0 <0.54.0`.
`agent-knowledge` 8.x requires interface `>=0.53.0`, so the previous `>=0.52.0 <0.53.0` range made no published set installable for a consumer that carries both packages.
Interface 0.53.0 is additive over 0.52.0 (strict per-turn interaction requests on Sandbox backend prompt options); typecheck and the test suite pass against 0.53.0.
A consumer on interface 0.52.x must move to 0.53.x when it adopts this release.
- Move the `@tangle-network/agent-eval` peer floor to 0.145.15, the release `agent-knowledge` 8.0.1 requires (`>=0.145.14`).
The development catalog moves `agent-knowledge` to 8.0.1 for the same reason.
- Move the `@tangle-network/agent-core` dependency to 0.9.0, the version `agent-eval` 0.145.15 depends on, so a consumer install holds one copy.
- Move the Sandbox dependency and peer floor to 0.26.2.
No runtime behavior changes.

## 0.135.2

- Publish the 0.135.1 content.
The v0.135.1 tag never published: its release commit skipped `generate:testing-fixture`, so the Publish verify step failed on stale fixture versions, and the fixture fix (#870) moved the tip of `main` past the tag.
No runtime behavior changes.

## 0.135.1

### The caller-brain seam is production on `runGraph` (#694, option A)

`RunGraphOptions.brain` accepts a caller-owned `ToolLoopChat` on the `/kernel` production entry.
The root driver's inference becomes caller data: a deterministic conversation driver or a persona loop that makes its own LLM calls can drive a graph without a `/testing` detour, and the graph machinery around the seam — node pinning, directive delivery, the edge ledger, the journal twin — is the same shipped path.
This is the seam the multishot→`runGraph` consumer migrations require (issue #694, phase 4): strict-alternation driver orchestration must be caller-owned for the recorded artifacts to stay byte-compatible.

Graduation evidence per [docs/STABILITY.md](./docs/STABILITY.md):

- Tests: `tests/kernel/graph.test.ts` ("the caller-brain seam on the production surface") — a caller brain drives the 2-node graph to completion and the edge ledger plus its journal twin match the router-brained run row for row; the two refusals below are asserted; the router-brained default is proven unchanged.
- Curated doc: `docs/canonical-api.md` (the `/kernel` table's `runGraph(graph, { brain })` row).
- Consumer: `examples/graphs/user-sim-conversation.ts` runs the persona driver on the production surface end-to-end (`pnpm tsx examples/graphs/user-sim-conversation.ts`).
- Seam shape: `brain: ToolLoopChat` is unchanged since before 0.128.0; only its placement (test-only → production) moves in this release.

Contract details:

- Omitting `brain` leaves the router-brained default byte-identical: the root's model call derives from the root `AgentProfile` exactly as before.
- With a brain, the root profile keeps prompt control (`prompt-control-execution` materialization — `systemPrompt`/`instructions` still apply). Model selection, provider-identity validation (`expectedModel`), and per-turn usage reporting move to the caller.
- Fail-loud refusals before any compute: `brain` + `driverBackend` (two answers to who makes the root's model calls), and `brain` on a root whose profile declares an external harness (the harness IS that root's brain).
- `/kernel` re-exports `ToolLoopChat` / `ToolLoopCallContext` so a consumer can type its brain from the production entry.
- `supervise` and `supervisorAgent` keep refusing direct brain injection; the graduated surface is the graph root only. The `/testing` entry (`runGraphWithTestBrain`, `RunGraphTestOptions`) keeps working as an alias for tests written before this release.

## 0.135.0

### workerFromBackend honors `continuity: 'resume'` on the bridge backend

The backend-derived worker seam re-attaches cli-bridge sessions (#694, the chat-transport resume executor's bridge arm).
A bridge session id IS the harness conversation key — cli-bridge maps it to the CLI's own resume (opencode `-s <id>`, claude `--resume`) — so a resume spawn is real session re-attachment, never a fresh session wearing a `resume` stamp.

- `workerFromBackend` records the session id each supervised bridge spawn was bound to, keyed by the worker id the Scope assigned. A `continuity: 'resume'` spawn binds the prior worker's recorded session id (`spawnContext.resume.ofWorker`) instead of deriving a fresh one, so the new worker continues the exact harness conversation. A fresh → resume → resume chain stays on ONE session.
- The record is process-local by construction, which matches the kernel's documented resume boundary: a prior process's workers are not resume targets.
- Fail-loud contract unchanged everywhere else: a non-bridge backend still refuses a resume spawn (its executors have no re-attachable session), and a resume of a worker this seam never bound a session for refuses by name. Every refusal throws BEFORE a worker exists, so the kernel never ledgers `continuity: 'resume'` over a session that was not re-attached.
- `runGraph` handed a `backend: 'bridge'` config now honors a delegates edge's `continuity: 'resume'` natively — the revise-edge pattern (write fresh, revise by resuming the writer's session) runs without a custom `makeWorkerAgent`.
- FIX, found by the live proof: the derived external session id now scopes by the spawning manager node. Assignment ordinals restart at `ordinal:0` under every manager, so the unscoped digest mapped worker 1 of EVERY run — and of every sibling manager — to ONE bridge session id; on a bridge with a persistent session store, a `'fresh'` spawn then silently continued a foreign run's harness conversation (measured live: three separate runs shared one claude conversation, `turns: 6`). Durable recovery within a run is unchanged (a replay re-issues the same manager node id and assignments). Migration: a journaled run from an older version replayed under this version derives DIFFERENT session ids and will not re-attach its old harness sessions.

## 0.134.4

- Consume Core 0.8.0, Eval 0.145.11, Interface 0.52.0, Knowledge 7.2.6, Profile Materialize 0.14.2, and Sandbox 0.26.1 as one compatible dependency set.
- Use Sandbox 0.26's live `branch(count)` API for shared-context fanout while retaining the legacy checkpoint path for custom clients.
- Preserve the router's usage-limit result and accounted input tokens in signed model-settlement evidence required by Interface 0.52.

## 0.134.3

- Bridge terminal accounting no longer creates a second empty provider attempt when the billed dollar amount is unknown.
- Consumers that inspect `SpawnEvent` must ignore `metered` events with `accountingOnly: true` when counting provider executions.
- Continue rejecting genuine provider attempts without a provider model identity; this release does not weaken that check.

## 0.134.2

- Make the supervised token charge additive: `input - cacheRead + output`, which equals `freshInput + cacheWrite + output` under a complete cache split. A spend that folded a classified turn together with an unclassified one previously fell back to the rolled-up prompt total for the whole aggregate, so one unreported turn re-charged every cached prefix beside it.
- Credit no cache read whose reported classes do not fit inside the prompt total they partition, at the record AND in the fold: `addTokenUsage` no longer accumulates the classes of a turn that overflowed its own `input`, because the accumulator's larger total would otherwise absorb the overflow and charge the aggregate less than its records. The charge is never below the output tokens, and a zero prompt total charges no prompt tokens.
- The token channel trusts a reported cache read the same way it trusts a reported `input`. It is an accounting unit, not a trust boundary against a provider that misreports its own usage.
- Accept a `Spend` whose cache classes cover only part of `input` when it carries `cacheBreakdownKnown: false`. Requiring an exact partition there rejected the shape aggregation produces, and a resumed pool restored from such a record failed at construction. Classes that EXCEED `input` are still refused, and a spend claiming a complete split must still partition `input` exactly.
- `equalKOnCost` now rates a rolled-up arm at what the pool charged it, including trees where one node reported no cache split.

## 0.134.1

- Preserve a cli-bridge root's known profile materialization when Runtime exhausts the token budget after the bridge emits its terminal receipt.
- An accepted `submit_result` winner and the original budget diagnostic now survive together.
- Consumers that read failed-run trees must keep using a known materialization receipt when the result is `budget-exhausted`; they must not replace it with `unknown`.

## 0.134.0

- BEHAVIOR CHANGE: the supervised token budget now charges each token once, when it first enters the context — `freshInput + cacheWrite + output`. It previously charged the rolled-up prompt total, which counts a cached prefix again on every turn that reads it.
- Your existing `maxTokens` numbers are unchanged, but the unit they measure is not. On a 299-run fleet cache was 98.2% of the counted prompt total, so a run that died at about 1.8% of its declared budget now gets the budget it declared.
- Migration: a caller who lowered `maxTokens` to compensate for the old inflation will get much longer runs. Re-derive that ceiling from newly-presented tokens before the next campaign.
- `BudgetReadout` and `Scope.budget` gain `cacheBreakdownKnown`. It reads false once the pool charged a spend whose cache split it could not read; `tokensLeft` is then an upper bound on newly-presented work, not a measurement. A provider that reports no split still spends against the cap, exactly as an unreported token count does.
- `equalKOnCost` compares arms on the same charged unit, so two arms doing identical new work no longer read as unequal compute because their cache hit rates differed.
- The token cap no longer bounds the cost of cache reads. Dollars are bounded only by `maxUsd`, which is optional and unset on nearly every run today — budget it explicitly when cost matters.

## 0.133.8

- Stop an external supervisor's active harness after `submit_result` accepts a result or `stop` declares completion.
- Custom `DriveHarness` implementations should honor the new `stopSignal` so they stop provider work after completion.

## 0.133.7

- Preserve cli-bridge profile materialization receipts when a terminal provider error follows the receipt.
- Emit an explicit unknown dollar-usage event when a bridge turn has no trusted billed-cost receipt.
- Retry only an explicit `candidate_grant_draining` settlement response until the caller deadline.
- Consumers that require exact dollar settlement must treat `usdKnown: false` as unknown until a trusted provider or billing receipt is available.

## 0.133.6

- The direct protected model-grant port accepts an optional caller-declared `maxTotalTokens` cap across input and output tokens.
- Bind that cap into the exact reservation response and reject a final ledger that exceeds it or omits token usage.
- Signed execution plans in the Interface 0.47 cohort remain unchanged; only the direct protected model-grant port accepts this field.

## 0.133.3

- Preserve the provider-served model snapshot in official optimizer cost receipts so Eval can match the response, receipt, and execution evidence.

## 0.133.2

- Accept a routed response when its served-provider prefix differs from the profile's gateway prefix but its model name matches.
- Preserve the complete provider-qualified model and snapshot in execution evidence.
- Reject a different model name, a changed snapshot, or a missing snapshot when the profile pins one.

## 0.133.1

- Preserve provider-served model identity for every Runtime inference attempt, including paid executions that abort before terminal materialization.
- Keep provider identity separate from the planned materialization alias and replay it through settled tree records.
- Consumers that derive billing identity from supervised trees must use `providerModel` evidence and treat missing or conflicting attempts as unknown.

## 0.133.0

- Require an awaited `onAdmission` durability hook on `startRetainedRun`, called after environment creation and after dispatch, before the start promise resolves.
  Migration: every `startRetainedRun` caller must add `onAdmission` and persist each record before the hook returns.
- Mint deterministic dispatch identity from `(idempotencyKey, turnId)` when the caller omits `identity`, and verify after dispatch that the provider honored it; a mismatch fails with `RetainedRunDispatchBindingError` carrying the provider's returned reference.
- Add `recoverRetainedRun(...)`: from pre-dispatch admission coordinates it reports `recovered`, `not_found`, or `unverifiable`; `unverifiable` is never destroy-safe.
- Fail a start whose admission hook rejects with `RetainedRunAdmissionError` and keep the environment for recovery.
- Write the retained recovery keys into provider create metadata; the runtime keys overwrite same-named caller keys, and other caller keys stay preserved.

## 0.132.13

- Normalize official optimizer cost receipts to the requested profile model while preserving the provider-served identity in response evidence.

## 0.132.12

- Accept a provider-qualified served model when its base model and snapshot match the exact `AgentProfile` model.
- Use one model identity comparison for direct optimizer calls and recursive Eval dispatch.

## 0.132.11

- Consume Core 0.6.1, Eval 0.145.2, Interface 0.47.0, Knowledge 7.2.4, Profile Materialize 0.14.0, and Sandbox 0.21.1 as one compatible dependency set.
- Raise the Eval, Interface, and Sandbox peer ranges to the current shared release cohort.

## 0.132.10

- Send the request-scoped model gateway URL with its protected token on every bridge request and reconnect.
- Bind both protected credential digests to the durable bridge run identity.
- Reject token-only, changed-URL, and non-HTTPS protected routes without exposing secret values or private URL paths.

## 0.132.9

- Add `runProtectedAgentCandidateModelGrant(...)` for one bounded resolve, reserve, activate, execute, and settle lifecycle.
- Preserve callback and settlement failures together, and settle activated failures as `failed` or preparation failures as `preparation-failed`.

## 0.132.8

- Add request-scoped model credentials for loopback cli-bridge execution.
- Resolve the credential before each bridge POST and resend it after reconnect.
- Keep the credential value out of snapshots, artifacts, and errors.

## 0.132.7

- Make repeated finalization of the same root execution binding idempotent after a supported resume.
- Continue to reject a different binding for the same attempt as journal corruption.

## 0.132.6

- Settle moving model identities from provider receipts for external harness roots.
- Reject missing, bare, mixed, or mismatched root model evidence before Eval records a known receipt.

## 0.132.5

- Preserve the provider's served model and snapshot fingerprint in bridge execution receipts.
- Consume Agent Eval 0.145.0 and Agent Knowledge 7.2.3 as one compatible dependency set.

## 0.132.4

- Consume Agent Eval 0.144.13 and Agent Knowledge 7.2.2 as one compatible dependency set.

## 0.132.1

- Add `candidatePopulation` to `improve(...)` results so consumers can inspect every verified optimizer candidate, including its exact profile, Interface diffs, parent lineage, and selection score.
- Consume Agent Eval 0.144.12 and Agent Knowledge 7.2.1 as one compatible dependency set.

## 0.131.7

- Add `superviseDispatch(...)` so `agent-eval` profile matrices admit and record a recursive Runtime tree before it spends.
- Refuse a one-model Eval receipt when a supervised tree has mixed or unknown model identities.
- Preserve complete prompt cache read/write telemetry through bridge, supervisor, journal, and Eval cost receipts.
- Keep partial cache telemetry and missing token receipts explicit instead of treating them as zero.
- Consume Agent Eval 0.144.10 and Agent Knowledge 7.2.0.

## 0.131.6

- Consume Agent Eval 0.144.8 and Agent Knowledge 7.1.3 as one exact dependency set.

## 0.131.4

- Accept and preserve cli-bridge's positive applied completion-token cap in Runtime materialization evidence.
- Reject zero, negative, fractional, or non-numeric applied caps before the evidence enters the journal.

## 0.131.3

- Preserve cli-bridge inference transport and observation evidence in Runtime materialization receipts and journal digests.

## 0.131.2

- Forward each exact `AgentProfile` completion-token ceiling to every initial and resumed CLI bridge request.
- Record the ceiling in the planned execution evidence, while the conserved Runtime budget remains independent.

## 0.131.1

- Return scalar and array MCP tool results through text content, and reserve `structuredContent` for non-null JSON objects.
- Prove string and object responses over stdio with the official MCP SDK, and reject results that JSON cannot serialize.

## 0.131.0

- Consume agent-profile-materialize 0.13.1 and Sandbox 0.19.4 with Interface 0.46.1, Eval 0.144.6, and Knowledge 7.1.2.
- Bind candidate system-prompt launch controls through the native harness plan, including OpenCode's generated primary agent.
- Keep Codex and Gemini prompt delivery fail-closed, and preserve separate replacement and additive controls for Claude Code, Pi, and Prime.

## 0.130.0

### Stability contract + first graduation

[docs/STABILITY.md](./docs/STABILITY.md) defines what `@stable` / `@experimental` promise consumers, the graduation bar (substantive tests + a curated-doc section + at least one real consumer + a 30-day quiet API + a CHANGELOG graduation entry), and the demotion/removal policy. A symbol tag wins over its module tag; an untagged symbol in an untagged module is experimental by default. This entry is the initial graduation: each family below is promoted at its current post-0.129.0 exact-profile shape with the evidence that passed the bar, and the 30-day breaking-change clock applies to every `@stable` symbol from this release forward.

Promoted `@experimental` → `@stable` (per-symbol and module-level):

- `runAgentRounds` + the kernel contract (`Driver`, `Validator`, `OutputAdapter`, `Iteration`, `LoopResult`, `AgentRunSpec`, `SandboxClient`, `ExecCtx`, `LoopTraceEmitter`, `RunAgentRoundsOptions`, and the trace-event/provenance closure in `src/runtime/types.ts`) — tests: `tests/kernel/` (`run-loop-harden`, `loop-dispatch` + the kernel suite); doc: `docs/canonical-api.md`; consumers: `bench/src/research-shot.ts`, `bench/src/corpus.ts`.
- `supervise` / `Scope` / `Supervisor` (+ `createScope` / `createSupervisor` via their module tags) — tests: tests/kernel/supervise.test.ts (since removed) (1,878 lines) + `coordination-driver` / `coordination-mcp`; docs: `docs/execution-model.md`, `docs/canonical-api.md`; consumers: `bench/src/gate.ts`, `examples/supervise`, `examples/supervisor-loop`.
- personify combinators `pipeline` / `fanout` / `loopUntil` / `panel` / `verify` / `widen` + `definePersona` / `runPersonified` — tests: `tests/kernel/personify.test.ts` (797 lines); doc: `docs/canonical-api.md`; consumers: `examples/graphs`, `bench/src/gate.ts`.
- the spawn journal family (`InMemorySpawnJournal`, `FileSpawnJournal`, `InMemoryResultBlobStore`, `FileResultBlobStore`, `replaySpawnTree`, the `SpawnForest*` views) — tests: `tests/runtime/spawn-journal-replay-identity.test.ts` + the kernel suite's journal assertions; doc: `docs/canonical-api.md`; consumers: `bench/src/gate.ts`, `examples/recursive-supervisor`.
- the `/mcp` delegation queue + stores + status tools (`DelegationTaskQueue`, the delegation store, the feedback store, `delegate`, `delegation_status`, `delegation_history`, `delegate_feedback`) — tests: `tests/mcp/` (`task-queue`, `task-queue-durable`, `delegation-store`, `delegation-status`, `delegation-history`, `delegate`, `delegate-feedback`); doc: `docs/agent-managed-compute/current-state.md`; consumers: the shipped `agent-runtime-mcp` server (`src/mcp/server.ts`) + `examples/supervisor-loop/run-supervisor-mcp.ts`.
- `/intelligence` (all six module-tagged modules: the barrel, `capability`, `delivery`, `effort`, `resolver`, `with-intelligence`) — tests: in-package (`capability` / `delivery` / `intelligence` / `with-intelligence`, ~1,969 lines); doc: `docs/intelligence-sdk.md`, whose status has been "shipped" since it landed; consumers: `examples/intelligence-recommend`, `examples/intelligence-webcode`, `examples/intelligence-drop-in`, `examples/self-improving-loop`.
- the improvement generators (`improve`, the agentic generator, the improvement driver, the raw-trace distiller, the reflective generator) — tests: `src/improvement/improve.test.ts` (919 lines) + the in-package suite; doc: `docs/canonical-api.md`; consumers: `bench/src/swe-bench-env.ts`, `examples/improve`.
- `streamAgentTurn` / `collectAgentTurn` + the turn types (`AgentTurnBackend`, `AgentTurnInput`, `AgentTurnUsage`, `CollectedAgentTurn`, `StreamAgentTurnOptions`) — tests: `src/runtime/stream-agent-turn.test.ts` (690 lines); doc: `docs/canonical-api.md`; consumers: `bench/src/router-turn.ts`, `bench/src/benchmarks/appworld.ts`, `examples/chat-handler`, `examples/runtime-run`.

Kept `@experimental`, each with the failing check:

- `Scope.resume` / `SupervisorOpts.resume` and `EventBus` / `createEventBus`: same-process replay only — live supervised-tree recovery after a coordinator restart and the durable cross-process mailbox are listed Not implemented in `docs/agent-managed-compute/README.md`.
- The detached/worktree delegation leaves (`src/mcp/delegates.ts`, `detached-coder`, `detached-turn`, the worktree harnesses, `local-harness`): the module doc records the unfinished `driveTurn`-over-a-detached-session resume path.
- The coordination MCP (src/mcp/tools/coordination.ts (since removed), `src/runtime/supervise/coordination-mcp.ts`): authenticated remote coordination is Not implemented.
- `LoopLineageOptions` / `RunAgentRoundsOptions.lineage` and the member-level extension points `Driver.selectWinner`, `SandboxClient.criuStatus`, `ExecCtx.onSandboxEvent`: opt-in surfaces whose platform contracts (session continuity, CRIU fork) are still being proven.

Newly tagged `@experimental` (previously untagged, unfinished):

- `src/agent/define-agent.ts` — manifests validate and load, but `runtime.act` is not wired end-to-end into the eval path (`unimplementedAgentRun` is the shipped default).
- `src/runtime/strategy-evolution.ts` — the multi-generation strategy search, a research surface.
- the `/candidate-execution` subpath barrel.
- the supervisor restart-recovery and event-bus durability members listed under "kept" above, now tagged explicitly at the symbol level.

Maturity now renders in the generated reference: `tsdoc.json` extends TypeDoc's base tag definitions, and each subpath barrel carries `@module`, so `docs/api/<subpath>.md` shows the module-level `Stable` / `Experimental` badge directly under the page title. Module-level tags previously rendered nowhere in `docs/api`.

## 0.129.0

- Require Agent Eval 0.144.4, Agent Interface 0.43.1, Agent Knowledge 7.0.11, and Sandbox 0.19.1 as one dependency set, and route the official-optimizer callback through Runtime's exact `AgentProfile` execution path.
- Reject model, provider, reasoning, prompt, tool, resource, harness, and generation-setting conflicts before transport; consumers must declare those fields in the profile.
- Require `defineLeaderboard` callers to supply an exact `baseProfile`; remove its `modelBackend` override so each matrix cell's profile remains the only model authority.
- Require generic coder, researcher, and supervised-knowledge paths to receive complete profiles; remove harness/model overlays and MCP environment alias ladders.
- Resolve Sandbox execution only from `AgentProfile.harness`; a backend type may confirm that choice but cannot replace it.
- Parse, detach, and deeply freeze a complete `AgentProfile` before Scope, registry, nested-driver, or personified execution can honor any built-in or caller-supplied executor.
- Require `driverChild(profile, ...)` and `worktreeLoopRunner({ rootProfile, ... })`; remove name-only driver and personified-root shortcuts.
- Remove the public `runLocalHarness` process shortcut; use `createWorktreeCliExecutor({ profile, ... })` directly or `createExecutor({ backend: 'cli-worktree', ... })` inside a supervised run so the CLI and model derive from one exact `AgentProfile`.
- Keep missing token usage and billed cost unknown, and report reasoning-token usage when the provider supplies it.
- Remove the `below-runtime-floor` member of `ReservationRejection` and `SpawnRejection` and the per-harness worker token floor behind it (aafd2a1b). The floor was one profile's lowest cumulative settlement on one model, applied to every `pi` child; Runtime now admits any child budget the pool can reserve and enforces it after measured spend ([budget accounting](docs/agent-managed-compute/reliability.md#caller-named-resource-accounting)). This entry was added on 2026-11-17 (#2694); 0.129.0 shipped without it.

### Removed public execution shortcuts

- Remove `driverLoopGenerator`, `DriverLoopGeneratorOptions`, `buildDriverSystem`, and `researchDriverNote`; use `improve({ surface: 'code', code: { profile, executorForWorktree, buildPrompt } })` or `agenticGenerator` so every authoring call uses the exact declared profile through Runtime.
- Remove `AGENTIC_PROFILE_RESOURCE_ROOT`; profile resources now travel inside the exact `AgentProfile` and Runtime materializes them at execution.
- Remove `AgentBackendKind`, `ResolveAgentBackendOptions`, `resolveAgentBackend`, `createOpenAICompatibleBackend`, and `BackendRetryPolicy`; select a built-in transport with `ExecutorConfig` and `createExecutor(...)`, bind it to an exact profile with `createProfileExecutionBackend(...)` for `runAgentTaskStream` or conversation APIs, or pass both directly to `streamAgentTurn`.
- Move retry configuration into `AgentProfile.model.metadata.retry`, including attempt count, per-attempt timeout, retryable status codes, exponential-backoff bounds, and jitter, so deleting the parallel backend API does not delete caller control.
- Remove the public Router chat and tool-loop API (`RouterConfig`, `RouterChatResult`, `RouterChatToolsResult`, `RouterToolCall`, `RouterToolLoopResult`, `routerChatWithUsage`, `routerChatWithTools`, `streamRouterChatWithTools`, `routerToolLoop`, and `routerBrain`); use `createExecutor(...)` plus `streamAgentTurn` and `collectAgentTurn`, use `ToolLoopToolCall` for the provider-neutral tool-call record, use `profileChatClient` for Eval integrations, or use `supervise(...)` for a profiled supervisor.
- Replace `ShotPersona` with `ShotSpec.profile`, which carries a complete exact profile instead of a prompt/model-only override.
- Remove `canonicalizeAuthoredProfile`; inputs must already satisfy `agentProfileSchema`, with no flat legacy spelling that Runtime silently repairs.
- Remove `authoredWorker`; use `workerFromBackend(...)`, which admits each complete profile through the same executor path as every other supervised worker.
- Remove the public `chatCompletionsTransport` constructor; inject an offline completion function through `ChatTransportExecutorOptions.complete`, or use an exact profile with `createExecutor(...)` for real execution.
- Remove `createPrimeIntellectBackend`; use `primeIntellectExecutorConfig(context)` with `createExecutor(...)`, then execute an exact profile through `streamAgentTurn` or bind it with `createProfileExecutionBackend(...)` when an `AgentExecutionBackend` is required.
- Remove `uiAuditorProfile`, `createInProcessUiAuditClient`, and their browser/judge option types; author a normal `AgentProfile`, execute it through Runtime, and keep using `UiAuditTask`, `encodeAuditTaskEnvelope`, `formatAuditorPrompt`, `parseAuditorEvents`, and `createUiAuditorValidator` from `/profiles`.
- Remove the bundled UI-audit example and the Playwright peer dependency because browser placement belongs to the caller-owned execution environment, not a profile-specific Runtime client.
- Remove direct model injection from `SuperviseOptions`, `RunGraphOptions`, and `SupervisorAgentDeps`, and remove `driverAgent`, `DriverAgentOptions`, and `ToolLoopChat` from `/kernel`; production supervisor calls now derive model execution only from the exact root `AgentProfile`, while deterministic scripted calls live under the explicit `/testing` entrypoint.
- Bind every root Router turn to one Runtime-authored cancellation signal, call id, and correlation id; preserve provider-observed model, prompt-cache, retry-attempt, reasoning-token, and billed-cost evidence; meter a mismatched model response before refusing its output; and reuse one nonempty idempotency key across all physical retries of the logical call.

## 0.128.0

### chat-transport executor: workers on a bare chat-completions transport

A first-class `Executor` whose runtime is a plain OpenAI-compatible `/v1/chat/completions` transport — the worker IS a model conversation, not a sandboxed process (#721).
What every offline test faked through `AgentSpec.executor` is now a shipped, supported leaf: node pinning, conserved spend, settle/verdict, and the journal + edge ledger all apply to a chat worker.

New kernel exports (`src/runtime/supervise/chat-transport-executor.ts`):

- `chatTransportExecutor(options): Executor<string>` — one `execute` is one conversation SHOT: seed (fresh system prompt, or a resumed session's recorded history) + the task as the next user message, then completion → host tool calls → tool messages until the model answers without a tool call (or `maxTurnsPerShot`, default 200). Settles with the final assistant text as `out`. NON-streaming by design: the streaming `UsageEvent` channel cannot mark an unmetered turn (`tokens` has no `tokensKnown: false` twin — the documented limitation in `supervise/types`), while the one-shot `Spend` carries both honesty markers.
- Metering honesty: tokens from the transport's `usage` fields (`tokensKnown: false` when a turn omits them); dollars ONLY from the response's own cost fields (`usage.cost` / `usage.cost_usd` — `usdKnown: false` when absent). Never estimated from a local price table: this executor speaks to arbitrary endpoints whose models no local table can price.
- Fail-loud: transport failures (non-2xx, network faults, malformed completions) throw `ValidationError` — the scope's INFRA settle class — never a fake success. The turns that DID run are still recorded first, because resume-after-failure is a kernel-supported path.
- `ChatTransportTool` — the optional tool table: the OpenAI function spec the model sees plus the host-side `execute`; unknown tools and malformed arguments are fed back to the model as tool messages, never thrown.
- `chatCompletionsTransport({ url, bearer })` — the one buffered wire function (also the executor's default transport), exported so a paired harness can drive two arms through the SAME instance; `ChatTransportExecutorOptions.complete` injects a scripted transport for fully-offline runs (mirrors `RouterConfig.complete`).
- **Session continuity** — the executor is the resume consumer the kernel's `continuity: 'resume'` contract calls for: `createChatSessionStore()` keeps conversation histories keyed by settled worker id, `resume: WorkerResumeContext` continues `ofWorker`'s exact recorded message list (fails loud before any spend when the store has none — the same process-local resume boundary the kernel documents), and the finished conversation is recorded under `sessionKey` for the next resume.
- `chatWorkerSeam(options): MakeWorkerAgent` — the session-owning worker seam `workerFromBackend` refuses to be: profile model/prompt (including a graph's appended delegates directive) drive each spawn, `WorkerSpawnContext.resume` re-attaches through the seam's store keyed by kernel node ids, and an optional `deliverable` gates each settle through the existing `gateOnDeliverable` (settled ⟺ delivered).

New example + proof: `examples/graphs/user-sim-conversation.ts` — a CONVERSATION as a graph: a simulated user is a NODE (persona profile as the root), the product agent is a chat-transport worker, each dialogue turn is one ledgered `delegates` traversal with `continuity: 'resume'`, and the offline test (`tests/examples/user-sim-conversation.test.ts`) asserts the resumed message-history chain on the requests CAPTURED at the wire (turn k = turn k−1's whole message list + the prior assistant reply + the new user turn), the `fresh`/`resume`/`resume` ledger stamps, the executor-seam lineage, and the metered spend in the one conserved pool.

P1 parity live path fixed (the three audited #710 gaps, `examples/p1-parity`):

- Both arms' coders now share ONE substrate: the multishot arm's transport and the graph arm's `chatTransportExecutor` speak the same bare chat-completions endpoint with the same wire model, and the parity delegates edge declares `continuity: 'resume'` so the graph arm's shots continue one session exactly as `runMultishot`'s single transcript does. As previously wired the graph arm spawned a full cli-bridge harness worker against the multishot arm's bare chat calls — a substrate gap that invalidated any live parity number.
- The live graph arm now HAS a driver: the `'chat'` graph backend requires the reviewer brain's `RouterConfig` (previously the live arm shipped with neither `brain` nor `router` and could not run).
- No silent model fallback anywhere: the coder model rides its profile, the driver model is explicit per-arm substrate config (`MultishotArmBackend.driverModel` / `RouterConfig.model`), and the live entry requires `VB_CLI_BRIDGE_URL`, `VB_CLI_BRIDGE_BEARER`, `VB_PARITY_MODEL`, `VB_PARITY_ROUTER_URL`, `VB_PARITY_ROUTER_KEY`, `VB_PARITY_DRIVER_MODEL` — a missing variable fails loud; `'parity/unspecified'` is gone.

## 0.127.0

### Continuity is a first-class axis of delegates traversals

Fresh respawns, session RESUMES, and live steers are now all expressible as plain data, each a ledgered fact.

A `delegates` edge may declare `continuity: 'fresh' | 'resume'` — the default mode for that edge's spawn traversals (`'fresh'` is today's behavior; an edge without the field behaves byte-identically).
With `'resume'`, every spawn after the node's first re-attaches to the node's most recent SETTLED worker: the kernel spawns a NEW live worker bound to the SAME node whose spawn context carries `resume: { ofWorker, sequence }` (`WorkerSpawnContext.resume`, typed `WorkerResumeContext`), and the executor seam (`makeWorkerAgent`) owns the actual session re-attachment — e.g. mapping `ofWorker` to a backend session id.
The kernel keeps identity, ordering, ledger truth, and spend continuity: the resumed worker reserves from the same conserved pool, the ledger row's `workerId` is the NEW live worker, and the lineage rides the spawn context and the journal.
Traversal caps count resumes exactly like fresh spawns.

`spawn_agent` accepts a per-call `continuity` override that wins over the edge default in either direction, and resume fails closed with an actionable error at the tool:

- `resume-no-prior` — an explicit resume of a node with no settled prior worker (spawn it fresh first; the DECLARED edge default instead degrades to `'fresh'` on the node's first spawn).
- `resume-while-live` — a prior worker of the node is still live; steer is the live-worker channel, and the error says so.
- `resume-with-key` — a semantic key makes an assignment run-once; resume explicitly runs the node again.

`EdgeTraversal` and the journal `edge` event gain `continuity: 'fresh' | 'resume' | 'steer'` — spawn traversals stamp their effective mode, and every mid-run delivery into an already-live recipient (a driver steer leg, every analyzes delivery) stamps `'steer'` — zero ambiguity in the ledger about how each hop continued.
`validateGraph` refuses nonsense continuity values and analyzes edges carrying the field (analysts are spawned by the analyst machinery; every analyst run is a fresh session over settled evidence).

Threading: `SuperviseOptions` / `SupervisorAgentDeps` / `DriverAgentOptions` / `serveCoordinationMcp` / `CoordinationToolsOptions` gain `continuityByProfile?: Readonly<Record<string, ContinuityMode>>` (the per-profile-name default `runGraph` derives from delegates edges), and the kernel entry exports `ContinuityMode`, `WorkerResumeContext`, and `TraversalContinuity`.
Known limit, stated where it lives: resume lineage is PROCESS-LOCAL (the same boundary as the analyst-run marker) — workers settled by a prior process of a durable run are not resume targets. The built-in backend seam (`workerFromBackend`) cannot re-attach sessions and FAILS LOUD on a `'resume'` spawn rather than ledgering a resume that never happened; session-resuming `makeWorkerAgent` seams are the resume consumers. Resume after a FAILED prior worker is deliberately allowed — a crashed session may still be resumable, and the executor seam decides.

New example: `examples/graphs/shot-loop-resumed.ts` — the VB shot shape as data (reviewer root, coder node, `continuity: 'resume'`, `maxTraversals: 3`): shot 1 spawns `fresh`, shots 2–3 resume the prior settled session, proven offline in `tests/examples/graph-topologies.test.ts`.

### Python bridge install hints match the required Eval substrate

The documented `agent-eval-rpc` install commands — the `OfficialOptimizerUnavailableError` hint, the README's `officialGepa`/`officialSkillOpt` sections, and the bench GEPA seat hint — now pin `0.143.0`, the Python client published in lockstep with the `@tangle-network/agent-eval` range this package requires.
The previous hints pinned `0.131.0`/`0.133.0`, so following them installed a bridge older than the wire protocol the installed Eval package speaks.

## 0.126.0

### Runtime, Eval, and Knowledge use one truthful cost contract

- Runtime now requires `@tangle-network/agent-eval` `>=0.143.0 <0.144.0` and ships with `@tangle-network/agent-knowledge` `7.0.8`, so the installed stack records observed, estimated, and uncaptured campaign cost without a nested older Eval copy.
- Campaign caches written before Eval 0.143.0 without complete cost provenance stop default reuse.
  Callers may explicitly rerun only invalid cached cells or rerun the full campaign; Runtime does not guess that missing cost is zero.

### Steering policy is registry data; the loop-kernel steering-driver module is deleted

BREAKING. src/runtime/steering-drivers.ts (since removed) is deleted, and with it the kernel exports `steeringDriver`, `naiveDriver`, `dumbDriver`, `SteeringDirectiveData`, `SteeringDecision`, `ApplyContinuation`, `NaiveDriverOptions`, and `DumbDriverOptions`.
The steering POLICY texts stay where the graph reads them — registry data (`delegates/naive-continuation`, `delegates/dumb-continuation-pass` / `-fail` in the kernel prompt registry) a `delegates` edge attaches as versioned directives — so the naive/dumb control policies remain optimizable data rows; only the loop-kernel interpreter function is gone.
`defineLeaderboard`'s per-cell retry — the module's one consumer — is now `naiveRetryDriver` in `define-leaderboard.ts` with identical observable behavior: the same `'naive'` trace name, the same plan/decide semantics (re-run the same case verbatim until a shot is `valid` or the shot cap; `pick-winner` on any valid shot, else `refine` under the cap, `fail` at it), and the same leak-free firewall (reads only `verdict.valid`, never `notes`/`scores`).

Callers to update: anything importing `steeringDriver` / `naiveDriver` / `dumbDriver` from the kernel entry writes the equivalent bare `Driver` literal at its call site (plan: re-issue the task with the continuation folded in until valid or cap; decide: `pick-winner` on any valid shot, else `refine` under the cap, `fail` at it), carrying its continuation texts as its own data or as prompt-registry entries.

### The analyst can be a tool-equipped agent, and graphs watch their workers

An `analyzes` edge may now name a graph NODE as its analyst (`analyst: '<node-id>'`).
On each matching settle, `runGraph` spawns that node's pinned profile as a real WORKER through the same spawn machinery every worker uses (`Scope.spawn` + the `makeWorkerAgent` seam): its task is the edge's registry directive plus the settled worker's tool-trace evidence, its spend reserves from the graph's one conserved budget, its node is journaled and traced like any worker, and its settle OUTPUT is the findings — published and routed per `to` exactly like registry-analyst findings, with the same ledger rows and canonicalization.
Oracle doctrine holds structurally: an analyst node with a delegates edge pointing at it is refused, the driver cannot spawn it (`spawn_agent` still rejects non-worker nodes), an id living in both the registry and the nodes is refused as ambiguous, and an analyzes edge OVER an analyst node is refused because it would silently never fire.

- `AnalyzeOnSettleRoute` gains `agent?: AgentProfile` — the coordination-layer form of the node analyst, usable by direct `supervise()` callers; lens routes still require the `analysts` registry, agent routes do not.
- `WorkerSpawnContext` gains `analyst?: string`, the runtime-authored marker a node-pinning `makeWorkerAgent` reads to admit an analyst run it would refuse as a driver-authored spawn.
- An analyst run's settlement never enters the settled-worker ledger or the finalizer and never re-fires the analyst hook, so an analyst cannot cascade onto itself; a refused analyst spawn publishes `{ analystSpawnRefused }` and a failed run `{ analystRunFailed }` as findings — observable, never silent.

`RunGraphOptions` gains `watchWorkers` (mirroring `SuperviseOptions.watchWorkers`): the online detector panel now runs under `runGraph` with no leaf-seam wiring, raising `finding` events on the coordination bus the moment a live worker loops or error-storms.
`examples/graphs/watchdog-steer.ts` now uses the passthrough, and the new `examples/graphs/analyst-agent-review.ts` shows a tool-equipped reviewer node analyzing an implementer.
The kernel entry additionally exports the `WorkerWatchOptions` type.

Known limit: durable-run resume does not yet compose with analyst-node graphs — an analyst spawned by a prior process settles as an ordinary worker on resume (documented at the in-flight map in `coordination.ts`).

## 0.123.0

### Current shared contracts and honest CLI accounting

- Runtime now develops and publishes against Agent Eval 0.142.2, Agent Interface 0.43.0, Agent Knowledge 7.0.7, the profile materializer 0.10.2, and Sandbox 0.17.2.
- Runtime requires Agent Interface 0.43.x so every package in this release set uses the same profile contract.
- Runtime passes the canonical Agent Interface profile directly through Sandbox now that both packages share the same contract.
- A CLI worker that reports no usage now leaves token and dollar cost unknown instead of recording a measured zero.
- The 0.122.0 agent-graph API, which reached `main` without a published tag, ships in this release.

## 0.122.0

### Agent graphs: loops as data, edges you can audit

`runGraph` (new, `src/runtime/supervise/graph.ts`) runs a typed agent graph — nodes are AgentProfiles, edges are `delegates`/`analyzes` data rows — by composing `supervise()`; there is no second scheduler.
Every traversal lands in an EDGE LEDGER (`delivered | stripped | empty | unpropagated`, with byte counts) on the result and as `edge` events in the run journal, so a directive that never reached its target is an artifact, not a mystery.
Node pinning means a driver cannot smuggle capabilities into a worker it did not define; termination is enforced by a conserved budget plus a mandatory deliverable; delegates caps fail loud via `GraphEdgeCapError` while analyzes caps stay observability-only.
Edge directives resolve through a new versioned prompt registry (`prompts/<surface>/v<n>`, immutable versions, no silent fallback), making every edge a prompt-optimization target.

Consumer-visible changes that pay for this version:

- New dependency `@tangle-network/agent-trace-contract` — `deriveHexId` is now the only trace-id derivation in OTLP export (replaces the internal `padTraceId`).
- Trace propagation reads W3C `TRACEPARENT` first and dual-writes the legacy `TRACE_ID`/`PARENT_SPAN_ID` pair during migration.
- `finding` coordination events are producer-canonicalized to finite RFC 8785 JSON (nested `undefined` stripped; a non-serializable payload becomes a record of that fact), so a digesting subscriber can never make an event vanish.

## 0.121.0

- `pnpm run check:version-bump` (new, in the `ci` job) fails any change that alters a consumer-visible package surface without raising that package's version. Compared: every field npm copies into the published manifest — `exports`, `files`, `bin`, `directories`, `engines`, `typesVersions`, `dependencies`, `peerDependencies`, install-lifecycle `scripts`, `private` — plus the `pnpm-workspace.yaml` catalog pins those resolve through. A `catalog:` specifier is compared by what it RESOLVES to, because a byte-identical `"catalog:"` hiding a moved version is exactly how 0.119.0 shipped its peer range twice. Packages are keyed by name, not path, so relocating one still compares against what that name already published.

### Runtime accepts the current Sandbox release

`@tangle-network/sandbox@0.16.0` was published after Runtime 0.120.0 with execution-bound session controls, but Runtime's peer range still ended below 0.16.0.
An installation that explicitly selected every latest package therefore failed with `ERESOLVE` before application code could run.

Runtime now requires Sandbox `>=0.16.0 <0.17.0`, and its development cohort tests against 0.16.0.
The narrow profile type adapter remains necessary because Sandbox 0.16.0 is compiled against Interface 0.38.0 while Runtime is compiled against Interface 0.40.0; the profile crosses that adapter unchanged as data.

## 0.120.0

### The runtime's own supervision journal is readable again

src/durable/spawn-journal.ts (since removed) writes each supervision event wrapped in an envelope — `{kind:'event', root, event}`. Through agent-eval 0.140.0 `parseSupervisorTree` only understood the flat dialect, so it read `kind` as the literal string `event`, matched no tree event kind, and reported **zero spawns for every journal this package produces**. agent-eval 0.140.1 adds `readJournalRow`, which unwraps that envelope and tags the dialect `runtime-envelope`.

The fix therefore lives in agent-eval, but a consumer only receives it if this package's peer range admits it. The peer floor moves accordingly:

| Peer | 0.119.0 as published | 0.120.0 |
|---|---|---|
| `@tangle-network/agent-eval` | `>=0.139.2 <0.140.0` | `>=0.140.1 <0.141.0` |

`@tangle-network/agent-knowledge` moves `7.0.3` -> `7.0.4` in the same cohort because `scripts/verify-packed-cohort.mjs` asserts that knowledge's own agent-eval dependency EXACTLY equals the packed agent-eval version; `7.0.3` pins `0.139.2` and `7.0.4` pins `0.140.1`.

**Why this needed its own version.** The cohort move landed on main in #697 without a version bump, so main declared `0.119.0` — a version already on the registry carrying the OLD `>=0.139.2 <0.140.0` range. The publish workflow skips a version the registry already has, so re-tagging cannot correct it and the fix could not reach any consumer until this bump.

### Release checks no longer race the clock

- Three release checks no longer infer concurrency or process readiness from sub-second wall-clock sleeps; they wait for the event under test or allow their real container/process boundary to start.
- Candidate cleanup timeout coverage now advances a fake clock and observes the abort signal, while the Git-heavy knowledge activation checks use a process-boundary timeout that survives parallel CI load.

## 0.119.0

### No harness is special: eleven name branches become table rows

BREAKING. `LocalHarness` was a private three-member vocabulary (`'claude' | 'codex' | 'opencode'`) that spelled one harness differently from every other layer in the stack. It is now a narrowing of the shared `HarnessType`: **`'claude'` is renamed to `'claude-code'`**. `claude` remains the EXECUTABLE name and lives only in the harness table's `command` field.

Callers to update: `runLocalHarness({ harness })`, `harnessInvocation(harness, …)`, `runWorktreeHarness({ harness })`, `agenticGenerator({ harness })`, `createInProcessExecutor({ harnesses })`, `AuthoredHarness.harness`, and the `AGENT_RUNTIME_LOCAL_HARNESSES` env list. Anything that passed `'claude'` passes `'claude-code'`; `codex` and `opencode` are unchanged.

Deleting the alias removed `materializerHarness()` outright — a `LocalHarness` is now handed straight to the profile materializer with no translation.

**Reasoning effort now reaches claude-code and opencode.** `runWorktreeHarness` used to hard-REFUSE any profile carrying `model.reasoningEffort` unless the harness was codex, and `harnessInvocation` silently dropped it. Both read one capability table now:

- `claude-code` → `--effort <low|medium|high|xhigh|max>`; canonical `ultracode` is native `max`.
- `opencode` → `--variant <variant>`; canonical `ultracode` is `max`.
- `codex` → `-c model_reasoning_effort="…"`, unchanged.

A level a harness genuinely cannot express is still refused, and the refusal now lands in the pre-flight admission check (before any worktree exists) because the guard and the argv builder read the same rows. claude-code refuses `none` and `minimal` (its `--effort` has no such level); opencode refuses `none` (thinking-off is the absence of the flag).

**Permission bypass is a property of the workspace, not of one CLI.** `dangerouslySkipPermissions` was tested against `'claude'` in four places; three were caller-side duplication of the fourth, which dropped the flag for every other harness with no error. Each harness now declares its own bypass argv:

- `claude-code` → `--dangerously-skip-permissions` (unchanged).
- `codex` → `--sandbox workspace-write -c approval_policy="never"`. NEW: a codex worker in a disposable worktree previously had its bypass request silently dropped. It edits non-interactively now and **keeps its OS sandbox** — writes stay confined to the workspace. `--dangerously-bypass-approvals-and-sandbox` is deliberately NOT used: `codex exec` has no approval gate to stall on (`-a/--ask-for-approval` exists only on the top-level `codex`), so it would surrender the sandbox for nothing, and the sandbox is what keeps a worker's blast radius equal to its worktree.
- `opencode` → nothing; `opencode run` has no approval gate.
- Reproducible Codex is unchanged: its controlled config already pins `approval_policy="never"` with the sandbox intact, so the blanket bypass flag is suppressed rather than layered on top. Reproducible argv is byte-identical to 0.118.0.

**Other name branches replaced by rows, with no behaviour change:**

- `projectCandidateSystemPrompt`'s four-arm `switch (plan.harness)` and its conflicting-argument guard are now one `HARNESS_SYSTEM_PROMPTS` row per harness (executable + projection + conflict predicate). The guard's fail-OPEN default for an unlisted harness is gone: no row means the projection is refused.
- `harness === 'cli-base'` was re-derived at three call sites; it is now `harnessRunsAgent` / `agentHarness` in `src/runtime/harness-role.ts`.
- New exports on `@tangle-network/agent-runtime/mcp`: `DEFAULT_LOCAL_HARNESS`, `LOCAL_HARNESSES`, `localHarnessExecutable`, `harnessSupportsReasoningEffort`.

Deliberately KEPT: the `codexReproducible && harness !== 'codex'` guards (a codex-specific public option asserting caller self-consistency, not behaviour varying by name), and every `ExecutorConfig.backend` switch (a discriminated-union tag naming the materialization contract, not a harness name). Both now say so at the site.

## 0.118.0

Never published: the version bump landed on main but no tag was ever cut, so the registry went 0.117.0 -> 0.119.0. Everything below ships in 0.119.0.

### pi runs through the bridge, like every other harness

BREAKING. The bespoke pi executor is gone. cli-bridge already routes pi generically — `matches(m) => m === 'pi' || m.startsWith('pi/')` — so a second pi-only code path was duplication. A pi worker is now `createExecutor({ backend: 'bridge', bridgeUrl, bridgeBearer, model: 'pi/<provider>/<model>' })`, the same call every other harness uses.

Removed public exports: `piExecutor`, `PI_RUNTIME`, `piSeamKey`, `PiSeam`, `PiExecutorOutput`, `preparePiMcp`, `piMcpAdapterAvailable`, `buildPiMcpServers`, `PI_MCP_ADAPTER`, `PI_MCP_ADAPTER_ENV`, `PI_MCP_CONFIG_FLAG`, `PiMcpMount`, `PiMcpMountOptions`, `PiMcpPreparation`, `PiMcpReceipt`. The `{ backend: 'pi' }` arm of `ExecutorConfig` is removed, and the executor registry no longer pre-registers a `'pi'` runtime.

What the bridge path does BETTER, and the old executor dropped outright:

- `profile.model.reasoningEffort` is lowered to pi's `--thinking`.
- `profile.tools` is lowered to `--exclude-tools`.
- `profile.resources` (context / skills / commands / subagents / instructions) is materialized into the run directory.
- `profile.prompt.systemPrompt` is passed as a native `--system-prompt` file instead of being prepended to the task text.
- Consequently a pi backend is now held to `fullProfileMaterialization` in `workerFromBackend`, not the prompt-and-model-only contract. A profile that changes axes the old executor silently dropped is now honored rather than rejected.

What the bridge path does NOT do today, stated so no consumer is surprised:

- `Executor.progress()` and `Executor.traceSource()` are absent on `bridgeExecutor`. This is missing for every harness on the bridge, not only pi; tracked as #683.
- Mid-turn steering degrades. The bridge runs pi as `--print --mode json` with stdin closed, so a steer lands after the current run rather than at the next turn boundary, and an interrupt is a process-tree kill rather than pi's non-destructive injection.
- `PiSeam.args`, `PiSeam.env`, and a per-worker `bin` have no wire equivalent. A caller that pinned a specific pi binary or injected per-worker environment must configure it on the bridge server instead.
- `WORKER_TRACE_PROPAGATION` loses its `pi: true` row. The bridge has no environment channel to the worker, so a pi worker no longer inherits `TRACE_ID`/`PARENT_SPAN_ID` — honestly unpropagated rather than silently dropped, same as the other bridge-dispatched arms.
- MCP for pi is now the bridge's concern. agent-runtime no longer writes a `--mcp-config` file or checks for the `pi-mcp-adapter` extension.

Known consumers to migrate, none broken until they upgrade:

- `loops` — src/pi-worker.ts (since removed) and extensions/pi/loops.ts (since removed). The largest migration: `pi-worker.ts` builds the executor directly, and steering is the part that changes behaviour rather than just call shape. Pinned at 0.111.0.
- `supervisor-lab` — `bench/deepswe/live.ts:193`. A single `backend: 'pi'` in a benchmark rig; a call-shape change. Pinned at 0.116.0.
- `agent-eval-runtime-run-reader` — two test files reference the pi backend.

## 0.117.0

- Run every supervisor, including the root, from one complete `AgentProfile`, preserve exact profile/task/candidate identity through recursive delegation, and reject execution paths that would silently drop profile fields.
- Expose node-scoped product tools, product authorization for exact spawns and continuations, awaited replay-safe coordination observation, structured worker traces, trace-derived failure guidance, and caller cancellation across the complete recursive run.
- Make durable run and assignment identity stable across restart while retaining exact materialization, accounting, delivery, and settlement evidence for each node.
- Add live root-manager steering, trusted post-authorization manager/leaf classification, per-assignment completion checks, a cold recursive forest reader, and public exact-profile candidate conversion helpers.

## 0.116.0

### A supervisor tree spans machines

- When span recording is on, a spawned worker's environment carries `TRACE_ID` and `PARENT_SPAN_ID` — the run's trace and the span of the node that spawned it — using the env-var convention `src/mcp/trace-propagation.ts` already ships and already reads. A worker on a remote sandbox emits spans that join its parent's trace, so one tree assembles across machines with no viewer change and no second propagation format.
- At depth the parent is the IMMEDIATE spawning driver's span, not the root's, so a deep tree nests correctly rather than flattening.
- A caller that sets its own `TRACE_ID`/`PARENT_SPAN_ID` wins; theirs is never overwritten.
- Off when recording is off: no stamping, no behavior change.
- `WORKER_TRACE_PROPAGATION` states which backend arms carry the context — `pi`, `cli`, and `sandbox` do; `router`, `router-tools`, `bridge`, `cli-worktree`, and `provider` have no environment channel to a worker and say so rather than dropping silently. It is `satisfies Record<ExecutorConfig['backend'], boolean>`, so a ninth arm cannot be added without classifying it.

## 0.115.1

### A failed reconcile no longer strands the child's reservation

- Every fail-loud path in `BudgetPool.reconcile` threw BEFORE `open.delete(ticket.id)`, so a child that overspent any channel left its whole reservation open — `assertNoOpenTickets` then failed the run at the join barrier, on the SUCCESS path. Reconcile now decides the violation, settles unconditionally in straight-line arithmetic that cannot throw, and raises last. The assertion is unchanged: it is what caught this.
- Over-spend paths now commit the ACTUAL spend and let `free` go honestly negative, keeping `total ≡ free + reserved + committed` exact, rather than stranding a reservation at its ceiling forever.
- A child that declares no `maxUsd` is no longer read as declaring a `$0` ceiling. `ReservationTicket.reserved.usdBudgeted` records whether a ceiling was actually declared; an undeclared child's real dollars are committed and debited from a capped root's balance — the same treatment `observe()` already gives driver inference — so the cap stays enforceable and admission still closes once it is crossed. The field is optional and reads as `true` when absent, so a hand-built ticket keeps the strict reading.
- `usdKnown`, `usdTainted`, and `tokensKnown` semantics are untouched, verified byte-identical against the previous release for every uncapped-root case.

## 0.115.0

### A supervisor tree is an OTLP trace

- `supervise({ otel })` records the whole recursion as OTLP spans: one span per node, opened at spawn and closed at settle, parented so arbitrary depth nests correctly, with driver inference as LLM child spans under whichever node metered it. Off unless `otel` is passed — a run that omits it allocates no recorder and is byte-identical to before.
- Built as a pure `RuntimeHooks` observer over events `scope.ts` already emits, through the existing `otel-export.ts`. No second exporter, no new event, no change to the journal or to `supervise`'s result. `makeNestedScopeSeam` already re-seeds hooks into nested scopes, so one observer sees the whole tree.
- The trace id derives deterministically from `runId`, so a RESUMED run rejoins its own trace instead of forking a new one; a caller may supply a 32-hex id to join an outer trace.
- Attributes reuse the vocabulary already in use (`openinference.span.kind`, `agent.name`, `inference.*`, `llm.token_count.*`), with supervisor-specific facts namespaced under `tangle.supervise.*`.
- **Unknown is never zero**: a spend carrying `tokensKnown: false` or `usdKnown: false` emits NO token or cost attribute and sets the corresponding `tangle.supervise.*_known` flag to false instead.
- Telemetry cannot fail the work: an exporter that throws, rejects, or is a hostile proxy leaves the run's result unchanged. A node still open at finish is closed as unsettled rather than dropped.
- `supervise` also gains a general `hooks` passthrough; it could not reach `SupervisorOpts.hooks` at all before.

### pi MCP tools register natively

- Servers written for pi carry `directTools: true`, registering their tools as native pi tools instead of leaving them behind the generic `mcp` tool. Without it an agent must connect to the server and describe each verb before calling one: a measured run spent 58 turns and 639,632 input tokens on that discovery before it could delegate once. The same fix is in cli-bridge's pi materializer, so both writers agree.

### Cached prompt tokens are priced as cached

- The router reports a `prompt_cache` block (`read_tokens`, `write_tokens`, `read_savings_usd`) that this client discarded, so a cached prefix was billed at full local price. `PromptCacheUsage` now carries it and the reported saving is subtracted from the local estimate rather than a discount being re-derived here. A supervisor re-sends a growing transcript every turn, so this is most of a long run's real cost.
- Absent cache reporting stays absent — an unreported cache is not a miss, and a miss is not a zero saving.

## 0.114.0

Two changes found by running a real recursive pursuit rather than by reading code: the supervisor's brain could not stream, and the `pi` backend silently discarded almost every profile dimension it was handed.

### The router-brained supervisor can stream

- `RouterConfig.stream` opts a supervisor turn into SSE. `streamRouterChatWithTools` accumulates `delta.content`, `delta.reasoning_content`, and index-keyed `delta.tool_calls`, then returns the same `RouterChatToolsResult` the buffered call does. The buffered path is unchanged and remains the default.
- Why it matters: every supervisor turn was one buffered POST that had to complete in full before a byte came back, which is what an origin idle-timeout kills. Six live runs died that way.
- Usage accounting is preserved across both transports through one shared metering helper. A stream that ends with no usage chunk sets `usageUnknown`, so a broken `include_usage` contract is distinguishable from a brain that never reports usage — never a silent free turn.
- `stream: true` together with the buffered `complete` seam throws rather than quietly taking the buffered path.

### A driver turn is always metered

- **BREAKING (behavior):** the `if (res.usage || res.costUsd !== undefined)` guard is gone, so every driver turn reaches `scope.meter`. A turn that reported nothing is metered as an UNKNOWN turn (`tokensKnown: false`, following the existing `usdKnown` precedent) instead of being skipped as free. Under a root budget declaring `maxUsd`, an unknown-cost turn now fails the run loudly rather than accruing zero — a scripted or mock brain that reports no usage under a dollar cap will newly surface `driver-failed`.
- `BudgetReadout.tokensKnown` and `Scope.budget.tokensKnown` are optional additions: present and `false` once a settled turn reported no tokens, meaning `tokensLeft` is a ceiling rather than a measurement.
- Known limitations, documented in place at `coordination-driver.ts` and `types.ts`: a turn that THROWS is still unmetered, the compaction distiller's catch swallows one turn's cost, and `UsageEvent` has no tokens-unknown variant so a streaming executor cannot yet report one.

### The `pi` backend materializes MCP

- A profile's `mcp` servers now reach pi. pi ships no MCP of its own: support comes from the `pi-mcp-adapter` extension, so the executor writes a canonical `{mcpServers}` config and passes it with `--mcp-config`, and injects the adapter into the resolved extension load list when a profile declares MCP without naming it. The injection is reported on `progress().derived`, which survives a failed run.
- Fail closed: a profile declaring MCP when the adapter is not installed throws before pi is spawned, naming the adapter and where it was sought. Previously the run started tool-less and scored zero for the wrong reason — observed live, where a root spent 545,095 tokens over 54 turns hunting for a `spawn_agent` verb it had never been given.
- One config file per worker execution, written to the OS temp directory and removed on both the settle and error paths. Deriving it from the seam's `cwd` would have made two concurrent workers collide on one file, and would have left scratch state inside the workspace the worker operates on.
- A profile with no MCP is unchanged: no file, no flag, no injected extension.

## 0.113.1

### A router-brained supervisor can raise its completion ceiling

- `RouterConfig` gains `maxTokens`, forwarded by `routerBrain` to the tool-calling completion. It was previously unreachable: `routerBrain` passed only `temperature` and `toolChoice`, and `SuperviseOptions.router` takes a `RouterConfig`, so no caller could set it.
- Why it matters: a reasoning model spends the ceiling on hidden thinking BEFORE emitting a visible token. Observed twice in a row on a live run — the model spent 8,188 tokens on hidden reasoning, hit the provider ceiling, and returned no content, so the supervisor failed with a truncation error it had no way to prevent. A thinking model was effectively unusable as a router-brained supervisor.
- The tool-calling path still sends no `max_tokens` when the config names none, leaving the provider's own default in charge; this adds a knob rather than changing a default.

## 0.113.0

### A refused spawn says which kind of refusal it is

- `budget-exhausted` no longer covers two opposite conditions. A dollar request against a root that declares no `maxUsd` is refused as **`usd-unbudgeted`**: unsatisfiable at any amount, cleared only by giving the ROOT a dollar ceiling. A genuinely depleted balance keeps `budget-exhausted`, which a smaller request may still fit.
- `spawn_agent` returns an actionable `hint` alongside `usd-unbudgeted`, telling the driver that retrying smaller will fail identically.
- Found live: a root agent tried to spawn one child, read `budget-exhausted`, correctly ruled out the concurrency fence from `freeSlots: 2`, walked its child's `maxUsd` down to $0.01, failed identically every time, and spent 68,546 tokens ($0.061) before stopping to ask its caller for help. The rule was right and the diagnosis was impossible.
- **BREAKING:** `SpawnRejection` gains `'usd-unbudgeted'`, so an exhaustive `switch` over it must handle the new member. A caller that branched on `'budget-exhausted'` to detect this case must branch on `'usd-unbudgeted'` instead. `ReservationRejection` is exported for the pool's own two-member result.

## 0.112.0

The supervisor's public contract closes six gaps found by running a real recursive pursuit against the published stack. Four of the changes below are BREAKING for a consumer on 0.111.x; each names the migration.

### The root accepts a canonical AgentProfile

- `SupervisorProfile.model` accepts `string | AgentProfileModelHints`, and `SupervisorProfile` accepts a canonical `prompt` block. A caller passing an `AgentProfile` previously had its `model` object forwarded verbatim into `RouterConfig.model` (a string), producing a request the provider rejects, and its `prompt.systemPrompt` silently ignored.
- New exported `resolveSupervisorProfile(profile)` normalizes the two spellings with one documented precedence: a string `model` is the id, an object `model` resolves to `default`, and `prompt.systemPrompt` outranks the top-level spelling. Hints that name no id are the documented "profile names no model" case — the router config's model applies — because `AgentProfileModelHints.default` is optional upstream.
- `prompt.instructions` and `resources.instructions` are appended to the active prompt rather than dropped. A profile naming only instructions keeps the arm's standing prompt and appends to it.
- Two system prompts that are both set and differ throw, rather than one silently winning.
- **BREAKING (type, read position):** `SupervisorProfile.model` is no longer `string`. Consumer code that reads it back — including from the `DriveHarness` argument — must narrow, or call `resolveSupervisorProfile(profile).modelId`.
- **BREAKING (new throw):** a caller that previously passed a canonical profile and had its extra fields ignored may now throw on two disagreeing prompts, or on a `github` instructions ref that cannot be materialized while building a supervisor synchronously.

### `DriveHarness` receives the resolved prompt

- The harness argument object gains `systemPrompt?: string`. The profile is handed through by identity and never spread with an injected top-level key, so a canonical profile stays valid under `agentProfileSchema`.

### Code-valued run options can be named

- `deliverable`, `finalizer`, `analysts`, and `probes` each additionally accept a `string` name resolved against a new `SuperviseOptions.registry`, whose four tables are resolver ports (`{ resolve(name) }`) matching `WaitProbeRegistry` — so a recorded run configuration names what it wants and the caller binds the implementation, and a table with a thousand entries constructs nothing it does not use.
- An unknown name and a name with no table both throw `ConfigError` naming the option and the requested name.
- **BREAKING (type, read position):** these four option types are widened with `| string`; a wrapper that reads a field back off `SuperviseOptions` must narrow.

### The coordination server fails closed on a remote bind

- `SuperviseOptions.coordination` carries `{ host?, port?, allowUnauthenticatedRemote? }`, and the rule is enforced inside `serveCoordinationMcp` itself, not only at the composition sites: the verbs mount `spawn_agent`/`steer_agent`/`stop` with no authentication, so a non-loopback bind lets anyone who reaches the port spend the run's budget. A non-loopback host now requires an explicit `allowUnauthenticatedRemote: true`.
- A coordination binding on a router-brained supervisor throws: that arm serves no MCP, so the binding would be silently ignored.
- **BREAKING (new throw on a public export):** `serveCoordinationMcp({ …, host: '0.0.0.0' })` bound and listened on 0.111.0; it now throws `ConfigError` unless the exposure is acknowledged.

### `spawn_agent` publishes the child-profile shape

- The tool's `profile` parameter carries a JSON Schema derived from the canonical `agentProfileSchema` with a description on every published field, instead of one line of prose. A spawning root is told what a child profile looks like.
- The schema is computed on first tool-definition access rather than at module load, and a renamed upstream field degrades the published shape instead of throwing at import — a tool description must never brick `import '@tangle-network/agent-runtime/kernel'`.
- The published object is deep-frozen: one memoized schema is shared by every coordination toolbox in the process.

### The driver's error survives

- BEHAVIORAL CHANGE — `SupervisedResult`'s no-winner result gains a fourth reason, `driver-failed`, and splits into a discriminated union. A run whose driver `act()` rejected with no child ever having gone down and no breaker/abort/budget cause previously returned `reason: 'all-children-down'` with `downCount: 0`; it now returns `reason: 'driver-failed'` carrying a required `error: NoWinnerError` (`{ name, message, stack? }`, with a non-`Error` rejection normalized to `{ name: 'NonError', message }`). Two consequences for consumers: an exhaustive `switch` over `reason` no longer compiles until it handles `'driver-failed'`, and any code that keyed off `all-children-down` to detect a failed driver must key off `driver-failed` instead. The `all-children-down`, `aborted`, and `budget-exhausted` arms are unchanged and declare `error?: never` — a driver rejection outranked by one of those lifecycle causes is not carried on the result. Precedence is unchanged otherwise: breaker, abort, budget exhaustion, and a real `down` child all still outrank `driver-failed`.
- Export `NoWinnerError` from the runtime entrypoint (`./runtime`, alongside `SupervisedResult`) so a consumer handling `reason: 'driver-failed'` names the shape instead of retyping `{ name; message; stack? }`.

### Configuration faults throw `ConfigError`

- **BREAKING:** the registry and coordination-binding guards throw `ConfigError`, matching `assertModelAllowed`, rather than `ValidationError`. A caller catching `ValidationError` for configuration faults should catch `ConfigError`.

## 0.111.0

- Publish the supervisor-run persistence contract (`<root>/.agent/supervisor/<id>` — the one dot-dir for agent-owned state; pre-rename runs under `.loops/…` stay readable via `legacySupervisorRunDir`) that `traces analyze --supervisor-run-dir` reads: run-dir and inbox paths, steer records, and tolerant NDJSON reads.
- Add `copyUntrackedIntoClone` and `withUntrackedArtifacts` so worker clones carry the source working tree's untracked build artifacts without ever committing them back to the shared ref.
- Add `composeWorkerEvidence`, `settledWorkerOut`, and `closingWorkerNote` — the bounded settle-evidence composers for the exported `CompletionEvidence` discipline.
- Repair the publish cohort checkouts to the versions the catalog already demands (Interface 0.40.0, Eval 0.139.2, Knowledge 7.0.3); the v0.110.0 tag failed release verification on the stale pins and never reached npm.

## 0.110.0

- Align Runtime with the current published stack: agent-eval 0.138.0, agent-interface 0.40.0, agent-knowledge 7.0.0; peer ranges widen to eval `>=0.138.0 <0.139.0` and interface `>=0.40.0 <0.41.0`.
- Adopt interface 0.40 `AgentProfileConfigValue` for MCP server `args`/`env`: `resolveMcpServerLaunch` resolves public values and env secret-refs through the KeyProvider fail-closed (with `bearer` formatting), refuses secret-refs in argv, and rejects an env var declared secret on both the env and legacy metadata channels.
- Candidate profile freeze/thaw preserves config values instead of unwrapping them to schema-invalid strings; certified intelligence bindings wrap through `defineAgentProfilePublicConfig`.
- Implement eval 0.138's `TraceAnalysisStore` contract on the iterations store: real `hasTrace`/`hasSpans`, byte-ceiling span continuation (`omitted_span_ids`/`has_more`), and `total_matches` removed from search results.
- Sandbox 0.15.2 remains typed against interface 0.36; profiles cross that boundary as data through one commented adapter pair (`profileAsSandboxProfile`), to be removed when sandbox releases against 0.40.

## 0.109.2

- Align Runtime with Eval 0.135.2 and Knowledge 6.1.11 so every improvement path uses the corrected paired promotion decisions.

## 0.109.1

- Move `runToolLoop` and `streamToolLoop` to the Worker-safe `@tangle-network/agent-runtime/tool-loop` entrypoint.
- Keep the tool-loop bundle free of static external imports and exercise the exact packed entrypoint before publishing.

## 0.109.0

- Rename the public `./loops` entrypoint to `./kernel` and remove the old entrypoint.
- Export the kernel's main execution types from the package root for discovery without adding root runtime weight.
- Align Runtime with Eval 0.135.1 and Knowledge 6.1.10.

## 0.108.1

- Align Runtime with Eval 0.134.2 and Knowledge 6.1.8 so every knowledge and runtime evaluation uses complete multishot judge cost accounting.
- Retain both judge scores and cost records in the self-improving-loop example.
- Declare temporary TypeScript coding workspaces as ESM so their real tests run on Node 24.

## 0.108.0

- Add the edge-safe `@tangle-network/agent-runtime/durable` entrypoint for resumable chat turns with stable retry identities.
- Resume built-in supervised runs without repeating completed keyed work, while carrying prior settlements, questions, findings, wait deadlines, output trees, and spent budget into the new process.
- Add pluggable finalization with built-in best-output and collect-all modes, and prevent finalizers from reading outputs that did not pass completion checks.
- Require profile-improvement proposals to cite typed findings with explicit search or production origin.
- Serialize Git worktree metadata changes per repository while keeping candidate evaluation parallel.
- Align Runtime with Eval 0.134.1, Interface 0.36.0, Knowledge 6.1.7, Materialize 0.9.2, and Sandbox 0.15.2.

## 0.107.5

- Replace the invalid paired t-test in benchmark reports with `@tangle-network/agent-eval`'s cross-checked Wilcoxon signed-rank test.
- Report non-zero pairs, test method, attainable p-value floor, raw p-value, adjusted q-value, and explicit ties for every profile comparison.
- Align Runtime with `@tangle-network/agent-eval` 0.133.3 and `@tangle-network/agent-knowledge` 6.1.5, and derive packaged comparison sizes from Eval's minimum.

## 0.107.4

- Pack `@tangle-network/agent-interface` from its exact source commit alongside Eval, Knowledge, and Runtime before merge and publish.
- Align Runtime with `@tangle-network/agent-eval` 0.133.2 and `@tangle-network/agent-knowledge` 6.1.4.
- Resolve local archive overrides at the pnpm workspace root for nested packages.

## 0.107.3

- Add public proposal and private activation fixtures for profile-improvement consumer tests.
- Verify the exact Eval, Knowledge, and Runtime package archives together before merge and publish.
- Align the tested package cohort with `@tangle-network/agent-eval` 0.133.1, `@tangle-network/agent-knowledge` 6.1.3, and `@tangle-network/sandbox` 0.15.1.

## 0.107.2

- Align Runtime's tested Sandbox dependency and public peer contract with `@tangle-network/sandbox` 0.15.0.

## 0.107.1

- Add a budget-bound profile improvement cycle that turns trace findings into exact, reviewable profile proposals.
- Preserve one shared cost budget and the final-test split through analysis, optimization, measurement, review, and activation.
- Align Runtime with `@tangle-network/agent-eval` 0.133.0, `@tangle-network/agent-interface` 0.36.0, and `@tangle-network/agent-knowledge` 6.1.2.
- Check the packed `proposeAgentProfileImprovement` export so the public entrypoint cannot disappear silently.

## 0.106.0

- Align Runtime with `@tangle-network/agent-eval` 0.131.0, `@tangle-network/agent-interface` 0.35.0, `@tangle-network/agent-knowledge` 6.1.1, `@tangle-network/agent-profile-materialize` 0.9.0, and `@tangle-network/sandbox` 0.14.0.
- Require maintained Node 22.13 or newer, use pnpm 11.17.0, and use the newest TypeScript supported by TypeDoc.
- Require the matching Runtime peer ranges so incompatible consumers fail installation instead of mixing profile contracts.
- Record the exact tool-step count in candidate receipts and validate optimizer evidence on both candidate and profile comparisons.
- Reject secret values hidden in Sandbox passthrough options and rank measured cost ahead of unknown cost when quality ties.
- Remove `reportLoopUsage`; campaign integrations must use `loopDispatch` or `loopCampaignDispatch` so Eval admits paid work before execution and records its receipt.

## 0.105.0

- Add `officialGepa(...)` and `officialSkillOpt(...)` as Runtime adapters over the upstream GEPA and Microsoft SkillOpt implementations in `@tangle-network/agent-eval`.
- Require one complete `OptimizationMethod` for profile improvement and keep final-test scenarios outside optimizer input.
- Authorize every exact execution-capable profile candidate before it reaches an agent.
- Preserve resumed optimizer spend, model identity, package provenance, and separate optimization versus final-test costs in activation receipts.
- Verify released Python packages, pinned source revisions, resume behavior, concurrency, and packed external installs in CI.
- Keep code improvement on Runtime-owned isolated Git worktrees.
- Remove the retired local prompt, profile-diff, campaign OTLP, and record-only optimizer paths.
- Require `@tangle-network/agent-eval` 0.126.x.

## 0.104.0

- Add the Tangle Sandbox exact-process environment provider for verified candidate execution.

## 0.103.1

- Declare and test compatibility with `@tangle-network/agent-eval` 0.125.x; runtime behavior is unchanged.
