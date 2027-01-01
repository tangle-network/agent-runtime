---
name: supervise
description: Author and drive recursive AgentProfiles with explicit capabilities, evidence, and recovery.
---

# Supervise

Use this when Runtime coordination tools are attached.
Author agents that can perform the required work, then direct them from checked evidence.

## Author complete agents

Put research choices, methods, revision rules, and stopping criteria in each profile's prompt.
Runtime owns shared budgets, recursion limits, concurrency, cancellation, journals, and recovery.
The caller configures root execution through [SuperviseOptions](https://github.com/tangle-network/agent-runtime/blob/main/src/runtime/supervise/supervise.ts).
Per-assignment budgets, continuity, and keys belong to the [coordination tools](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-worker-tools.ts), not invented profile fields.

An agent receives recursive authority by declaring `agent_runtime_coordination_spawn_worker: true` in its tools.
Declare each other Runtime tool it needs explicitly.
Metadata describes work; it does not grant authority.
Every profile that can spawn workers carries the complete `skills/profile-authoring/SKILL.md` skill shipped beside this one, as an immutable inline snapshot with `resources.failOnError: true`.
The authored profile must explain its own ability to delegate; Runtime does not invent that policy.

Before creating or changing any profile, follow [profile authoring](../profile-authoring/SKILL.md): the audience and its acceptance test, the probed proxy gap, the referee, the honest null, and the profile contract.
The task names the concrete artifact and completion check; the profile names the method and granted capabilities.
A research director also carries the [research authoring reference](../profile-authoring/references/research-directors.md); mount it with the skill and preserve its digest.

## Direct the work

1. Split the objective into independent artifacts with checkable outcomes.
2. Start each assignment with a stable semantic key and a deliberate budget.
   Fill available capacity while distinct useful assignments remain.
3. When you are waiting for workers, end your turn. You will be woken with what happened: each settlement and finding, a message from your lead, and a notice before your deadline.
   A heartbeat wake with nothing new does not establish failure.
   Use granted analysts on settled workers and inspect live detector findings when the configured backend supports them.
   Record which finding changed an assignment, profile, claim, or check; give an evidence-backed reason for rejecting it.
4. Inspect quiet or stalled workers with `observe_agent` before steering them.
   A worker with `waitingForMachine` has no machine and does no work yet. Wait, cancel it, ask for a smaller machine or do the work yourself; a message you send it is held until it starts.
   A worker with `gate: "seat"` waits for a model account until `resumeAt` and reads nothing before then. With `willRunInThisRun: false` it will not run in this run: cancel it or do the work yourself, and do not steer it.
   Correct an observed wrong path, missing requirement, or new evidence.
5. Check each returned artifact before using it.
   Preserve failed attempts and change the profile or assignment when evidence supports another attempt.
   Retain the actor, reason, cited evidence, prior profile digest, and successor identity through the existing change and execution records.
6. After recovery, reconcile the journal, roster, settlements, questions, findings, and spend before creating replacements.

Use `continuity: 'resume'` to continue the most recent settled worker with that profile name.
A worker on a provider's own computer resumes on a new one: its earlier files are gone, and its conversation too unless the provider kept it elsewhere.
Write what it needs into the task.
A resumed assignment is a new execution and cannot carry a run-once key.
Completed keys resolve to committed results; an uncertain prior dispatch must be reconciled before replacement.
Stop at checked success, an authorized resource limit, cancellation, or a demonstrated dead end.
A quiet worker alone is not a reason to invent a deadline.

## Accept delivery

Inspect the artifact and its independent completion result.
For research, keep a readable account current: the question, what the evidence establishes, limitations, disputed claims, and the next consequential check.
Link exact artifacts and separate the scientific result from execution critique and external acceptance.
Preserve profile identities, assignment keys, parent-child links, continuations, costs, failures, and missing accounting.
Worker prose cannot approve its own result.
Use `submit_result` only when the attached check can validate this agent's artifact.
Calling `stop` ends coordination; it does not establish completion.

## Then consider

- `build-with-agent-runtime` when the product must change Runtime limits or adapters.
- `eval-engineering` when no existing check can separate success from failure.
- `verify` when required artifacts pass and delivery checks remain.
