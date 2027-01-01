---
name: profile-authoring
description: Author AgentProfiles that start on first spawn and deliver checked work, new or continued.
---

# Profile authoring

An excellent profile starts on first spawn, and its agent's result passes held-back acceptance and beats the best known result for the task at a recorded cost.
Before every spawn, follow *A profile that starts* and *A brief that delivers*; before a run that matters, set the bar and follow sections 1 to 9 as well.
Name the observed reason for a new or changed profile and the result that would reverse it.

References, mounted by path beside this skill when the work needs them:

- `references/profile-contract.md`: before writing `tools`, a harness, or a first profile; harness tool ids, Runtime verbs, a leaf that starts.
- `references/acceptance-examples.md`: when writing acceptance, a null certificate or traps; worked examples and edge cases.
- `references/research-directors.md`: when authoring or continuing a research director; every director carries it.
- `references/execution-and-credentials.md`: when the assignment includes cloud execution, accounts or persistence.

## Set the bar

Before writing the role, [set the bar](../be-ambitious/SKILL.md#set-the-bar): the best known result for this task with its source (the audience's published answer or benchmark row, a rival agent's result, the best earlier profile for this role) beside our number, the current profile's accepted-result rate and cost per accepted result.
Target a number that beats it through a change of kind (who is in the room, what is rewarded, the referee's family, a stricter instrument), not more instructions, and name the outside check: section 3's held-back acceptance.
The work is finished when that check shows the target met or the measured gap and its cause explain the miss; a profile that starts and passes its development check is necessary, not sufficient.

## Invent the organization, not a roster

Treat the executing agents as potentially capable of orders-of-magnitude more than the human-shaped plan assumes. MEGA COOK the real outcome: make the work way, way, way deeper, stronger, faster and more novel where that would matter. This is a search posture, not a measured gain or a claim of superhuman capability.

Before a consequential delegation, choose the most promising next move:

- **Ambition:** retain the original acceptance and authority. Find the expert move, primary evidence, best competing result and independent check. Do not substitute an easier outcome to obtain a pass.
- **Leverage:** challenge inherited constraints, not real constraints. Ask what would let us deliver the same outcome dramatically faster or better. Change the algorithm, representation, timing, tools or allocation of agency when that beats simply doing more of the same.
- **Unconventional search:** if the conventional route is genuinely inadequate, generate distinct hypotheses and try a cheap decisive falsifier. Novelty must beat a strong direct approach; do not manufacture a surprising answer to a routine task.
- **Organization:** work directly when the current executor can do it best. Otherwise author the complete profiles of the particular specialists, independent attackers, implementers or reviewers this next move needs. These are possibilities, not required roles. A known runnable profile is an execution seed, not a fixed personality. Give each child the outcome, task-specific ambitious instructions, useful evidence and actually available capabilities; choose the model, harness, tools and resources deliberately within the admitted options. Leave method choice to the child unless an exact protocol or comparison requires it.
- **Continuity:** when a route fails, use the retained artifacts and check to distinguish a bad hypothesis, a missing capability, a weak profile, an unavailable check and a real resource/model ceiling. Author a materially different next attempt where warranted. Resume the outstanding obligation, not the entire conversation. Keep independent starts independent where that is the question being tested.

Use these as judgment, not a mandatory planning document or extra agent call before every spawn. For routine work, take the direct route. For a long or ambitious goal, a parent can synthesize new instructions, select the relevant skills from available resources, and author a child or child manager on the fly. Attach this authoring capability to managers through the existing immutable resource contract. Give leaves only the task-relevant guidance. Do not automatically attach every creativity skill, require a named role, fill all slots, or use prompt length as the measure of intelligence. The result, not the size of the organization, is the objective. The independent evaluator remains impartial.

The methods build on this package's [be-ambitious](../be-ambitious/SKILL.md) and Attention Heads' [be-superintelligent](https://github.com/DannyMac180/skills/blob/d31bdc9679ff2e51677981c2d6781cf53669a4f0/be-superintelligent/SKILL.md), [be-delusional](https://github.com/DannyMac180/skills/blob/d31bdc9679ff2e51677981c2d6781cf53669a4f0/be-delusional/SKILL.md) and [move-37](https://github.com/DannyMac180/skills/blob/d31bdc9679ff2e51677981c2d6781cf53669a4f0/move-37/SKILL.md). Apply their useful methods in authorized execution rather than importing their interactive rewrite-and-stop steps or a separate failure-log system.

## A profile that starts

A refused profile fails before its first model turn, the same way on every retry.
Start from an admitted profile that already ran. Change `name`, `description` and task-specific `prompt.instructions` first; deliberately select or change other capabilities when the work warrants it, using the existing contract and actual admission/materialization checks. Do not copy an unrelated role or unneeded resources.

- `harness`, `model.provider`, `model.default`: a triple the harness serves and `allowedModels` admits; a vendor harness runs only its vendor's models.
- `model.metadata.credentialSource`: who pays. Leave it out. Set it only when the admitted profile for that seat names one, and then copy that value. A child on your own harness, provider and model gets yours when it runs where you run; the spawn reply lists it under `inherited`, and `payerNote` says when its payer reads as `router` instead. A graph node gets nothing from you: name its payer in the node's own profile. `"subscription"` starts only where this run has a subscription or connected plan for that harness and provider; a `tangle-router` worker needs no value.
- `tools`: a native tool you leave out stays on, subagents included; `false` needs its reason in `metadata.toolsOff`. Native ids only from the harness table in the contract reference; Runtime keys as `agent_runtime_coordination_<verb>: true`, exactly that prefix.
- `prompt`: the role, in `instructions`, on every harness; no `systemPrompt`. Use `appendSystemPrompt` only on `claude-code`, `opencode`, `pi` and `prime`.
- Every other part has its own field: a procedure is a skill in `resources.skills`, named for when to use it (Codex shows the agent only a skill's name and path), a helper is an entry in `subagents`. [Write an AgentProfile](https://github.com/tangle-network/agent-sdk/blob/main/packages/agent-interface/docs/agent-profile.md) has a whole example and how to ask what a harness takes. Runtime refuses `hooks`, MCP servers and connections on an agent you hire unless the run's owner allowed them.
- `resources`: `failOnError: true`; hand each file by path and let Runtime read the bytes, never retype it into `content`.

Write coordination keys on every child: one that names none, under a parent that can spawn, inherits spawn rights but no product verbs.
A leaf gets the product verbs it uses, `submit_result` and `report_blocked`.
A manager adds `agent_runtime_coordination_spawn_worker: true`, only the observation and steering verbs it uses, and carries this skill byte for byte as an inline resource with `resources.failOnError: true`.
Use Runtime spawn when a child needs its own record, budget or check; a harness's native subagent has none of them.
Before a large run, compare the materialization receipt and served tool list with what you wrote.
Keep credential values out of profiles, tasks, resources and journals.

## A brief that delivers

The assignment carries the work; the profile carries the role.
Every assignment names the target it must beat, the path to record it at, what checks the part, what to do when blocked, and when to check in.
Where a program reads the result, give the exact format with one literal example line.
Where a person reads, sees or uses it, name that person and what they must be able to do with it, hand over one strong example to equal, and leave the form to the agent.
Mount the design or writing skill that work needs on the profile; do not retype its rules into the brief.
Hand every file the child judges by path, never a summary.
Set `deadlineMs` from the work: it is a check-in, not a kill.
A manager waits by ending its turn; Runtime wakes it with each settlement, finding or message. It ends on an accepted `submit_result` or a bound, never with work open.
Require each child to record partial work where its parent can recover it.
Before retrying a failed child, read what it recorded; a retry names the specific failure in a new profile. After a transport error on spawn, observe before spawning again.

## 1. Name the audience and its acceptance test

Name the audience and the decision the result supports.
Quote its acceptance test from the source with its location, standing assumptions, exclusions and nondegeneracy conditions.
Keep the outcome classes it distinguishes (new, known, partial, conditional, reproduced null, stopped unverified, invalid, unassessed); a published answer counts as known.

## 2. Probe the proxy's gap before launch

The proxy is the check runnable during the work; its gap is everything it accepts and the audience rejects.
Plant trivial, excluded, published, degenerate and impossible cases: each must be refused or classed as known, or fix the proxy or narrow the claim.
Run it on one correct result in an unexpected allowed format; it must accept.
An LLM judge gates only after it beats always-reject on human-graded cases.

## 3. Keep acceptance out of the reward loop

Give agents a development check, and hold back a stricter acceptance check rerun from the delivered packet in a fresh environment by a party outside the authoring lineage.
Record root-authored claims in Knowledge before a child sees them; keep the headline gate fixed and report a stricter bar as a second line.

## 4. Choose roles and a model for each

Choose roles from the work, not this list. Where an exact checker enables broad search, inexpensive proposers may help; a hard conceptual bottleneck may need the strongest admitted reasoning model. A separate referee can challenge with an independent instrument; only the held-back check accepts. A monitor is useful when execution evidence needs diagnosis, not as a compulsory extra agent.
Choose each model from measured cost and quality, state its dollars, and admit it in `allowedModels`.
Spawn a helper for independent, checkable work long enough to repay a cold start.

## 5. Define success, the honest null, and the stop

Success is an accepted result that meets the target, or a reproduced null; an unknown outside verdict is not absent progress.
A search null counts only with a coverage certificate (space as data, one row per cell, a calibration cell, the reproducer's sha256) that the outside check reruns with its own registered reproducer; without one it is "stopped, unverified".
Grant `submit_result` only where Runtime gives the node a check, and list every harness tool a child needs, defaults included.
State what the agent does the moment its check passes; for continued research, read the continuation contract and set `maxBarren` from the measured feedback cadence.

## 6. Carry known traps

Write each trap as what the held-back acceptance refuses, never as what the proxy passes, and record it where the next author reads it.

## 7. Set budget and caps

Limits live in Runtime options and per-assignment budgets (`budget`, `workerSlots`, `maxDepth`, `allowedModels`, `continuation`); prompt text enforces none, and `maxTokens` settles after the work.

## 8. Register arms, a control and outcomes

Before launch, register the claim, the bar, arms, measures, useful-effect threshold and refuting result; run each credited ingredient against a control without it.

## 9. Record what makes a hack visible

Record the authored and effective profiles and the materialization receipt with each file's sha256; prove recursion through real child-to-grandchild edges.
Keep unknown cost, output and state unknown, never zero or success.

## Checklist

Store this with the registration before launch.

```text
Bar: best known result and source, our number, target, mechanism, outside check:
Starts: triple, credentialSource, tool ids, coordination keys, no systemPrompt, failOnError, files by path:
Assignment: target, path, format line (a program reads it) or reader and example (a person does), check, blocked rule, check-in:
Audience, decision, quoted acceptance test, outcome classes:
Proxy and gap probe; held-back acceptance (who, where, from what):
Roles and models with dollars; null certificate and reproducer:
Stop, continuation, deadline, maxBarren, budget; traps; arms and control:
```

## Then consider

- `supervise` to drive the tree once its profiles exist.
- `eval-engineering` when a judge or checker has no calibration yet.
- `evolve` when the claim compares arms or climbs a measured target.
