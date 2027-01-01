# Comparing strategies

A strategy is one way to spend a budget of shots on a task that has a check.
This page says which two strategies to compare for which question, and what the comparison leaves open.
It reports no result: the tests run these strategies against a scripted model, which shows what each worker is told and how it is scored, not which one is better.

| Strategy | Artifacts | Conversation | Between shots |
|---|---|---|---|
| `sample` | one per shot | new for every shot | nothing; all shots run at once |
| `refine` | one | continued | a reviewer reads the trajectory and says what to correct |
| `relay` | one | new for every shot | the leaving worker's trajectory becomes a written handoff |
| `board({ members })` | one per member | continued per member | members read each other's notes |
| `board({ members, notes: false })` | one per member | continued per member | the same "continue" message, without notes |

## Which pair answers which question

| Question | Compare | Still different between the two |
|---|---|---|
| Do shared notes help a team? | `board({ members })` with `board({ members, notes: false })`, same members and budget | Tokens: the notes cost model calls and make prompts longer. |
| Is it better to continue a few attempts or to start more of them? | `board({ members, notes: false })` with `sample` | The number of artifacts and the depth of each, which is the question. `sample` also never stops early, and it leaves out an artifact whose shot failed. |
| Does a fresh worker with a handoff beat one long conversation? | `relay` with `refine` | More than the context. The reviewer corrects, a handoff reports. The reviewer reads the first 1,200 characters of the trajectory, the handoff writer the first 7,000. `refine` ends when its reviewer is satisfied or a shot fails; `relay` goes on. |
| Does a team beat one line of work? | `board` with `relay` or `refine` | The team has several artifacts and the check picks the best one. That alone raises a score. Compare with `board({ notes: false })` or `sample` before crediting the notes. |
| Do direct messages beat a board? | Not possible with strategies alone | Direct messages are `supervise(..., { peerMail: true })`: a manager decides who works, and workers write to whom and when they like while they work. Compared with `board`, the manager, the timing and the receiver all change at once. Score its artifact with the same check, count the manager's tokens, and run it with `peerMail` off as its own control. |

Compare `board` with `sample` for the notes and you measure two things at once: notes, and depth against breadth.

## How a score is made

`scoring: 'final'` checks every artifact as the strategy left it, once more after its last shot, and counts the best artifact.
`refine`, `relay`, `sample` and `board` always count this way.
A single shot in `sample` is its artifact's last, so its own check is the final one.

`scoring: 'best'` counts the highest check after any shot, even if a later shot damaged the artifact.
It is the default of `defineStrategy`, so also of `adaptiveRefine`, `sampleThenRefine` and `structuralRollout`.
A strategy scored this way gains from every extra look, most of all with a check that is not deterministic.

`runBenchmark` and `runStrategyEvolution` score every `defineStrategy` strategy by `final`.
For your own runs, pass `scoring: 'final'` to `runAgentic`.
The result and each benchmark cell name the rule in `scoring`.
A driver written by hand decides its own score, and `printBenchmarkReport` warns when it does not name `final`.

The score comes from the environment's check, never from the strategy.
An authored module must default-export what `defineStrategy` returned; a module with a driver of its own is refused. Its only import is `defineStrategy`, because the harness's own classes come from the same package.
Everything a strategy's body gets is a frozen copy or a result of its own, so changing it changes no score, count or budget:

- `task` is what the task says to a worker: `id`, `userPrompt`, and the keys of `meta` listed in `shownMeta` (by default `visibleChecks` and `entryPoint`). An answer kept in `meta` stays with the environment.
- `opts` holds the worker's and the analyst's profile.
- An artifact is a name, without the environment's `ctx`. It is checked and closed after every shot on it is done, and only if a shot worked on it.
- What the body passes in is copied before anything is checked, so a value that runs code when it is read gains nothing.
- The body can open at most `budget` artifacts. One more is its own error and scores zero; it does not count as a fault of the environment. The tools of an artifact are asked for once.
- `shot` starts at most `budget` shots, then returns null. `shots`, `completions` and `progression` are the harness's own counts.

A body still decides what a shot is: its messages, instructions, tools and profile, so also its model. A strategy that names a stronger model wins by that model; look at `usd` beside the score.
These checks guard a score against an authored body that games it. They are not a security sandbox: the import check reads text, and authored code runs in the same process, where it could replace JavaScript's own functions or build code from strings. Run code you do not trust in isolation.

With several artifacts, both rules let the check choose the best.
`structuralRollout` therefore reports its best candidate, not the one its own visible checks selected.

## Choosing tasks for a comparison

`final` is only as strict as the environment's `score`.
`createVerifierEnvironment` counts the best of all submissions by default, so every submission is a guess, `final` changes nothing, and a strategy with more turns guesses more often.
Set `counts: 'last'` when you compare strategies on answer tasks.
The default suits a check that a wrong answer cannot pass, such as a proof checker, where another try is work and not luck.

An environment says "not scored" in one way: its `score` throws. `passes: 0` is a zero the agent earned, and `total: 0` is taken as a throw because no check was left. The SWE-bench environment and the other environments in `bench/` follow this.
`runBenchmark` then gives that strategy no cell, names the fault in `faults`, and leaves the task out for every strategy, so all means cover the same tasks.
It does not try again; `runStrategyEvolution` does.
A strategy with more artifacts is checked more often, so a checker that often fails removes more tasks when such a strategy takes part. Read `excluded` before the scores.
Leaving a task out is fair only when the fault has nothing to do with the work. A strategy whose own work breaks the check would be spared its zeros. On SWE-bench, a patch that does not apply or makes the tests run past the time limit scores zero, as SWE-bench itself counts it; any other evaluator error is not scored. A slow machine can look like such a patch, so run each task's reference patch once on the same machine first, and use only tasks that finish well inside the limit. `faults` counts the failures per strategy, and `printBenchmarkReport` warns when the counts differ; then read the excluded tasks before you compare.

Two limits on SWE-bench are left. In `swebench` 4.1.0, a test that prints a byte that is not UTF-8 ends as such an other error, so a patch can still leave its own task out; the fault then says `no EvaluationError in its log`. Version 5.0.2 reads that output, but the adapter refuses 5.x: its dataset, `princeton-nlp/SWE-bench_Verified`, lacks columns that 5.x reads, such as `image` and `eval_script`.
And paths that look like tests are left out of the graded patch, also where they are product code, such as `django/test/`. `edit_file` refuses those paths, so a worker learns it at once, but a task whose solution lies there cannot be solved.

## Equal budget is not equal tokens

`budget` counts shots. Reviews, handoffs and notes are extra model calls, and a longer conversation or a note makes every later prompt larger.
Compare at equal tokens: run each strategy at several budgets, and compare scores where the measured `tokens` are close.
Leave out a run with `tokensKnown: false`.
`board` needs a budget above its number of members, or nobody gets a second shot; it refuses less.
When the budget is not a multiple of the members, the last round is only for the first ones, with and without notes alike.

`refine` ends early when its reviewer finds nothing left to do.
That is fair when the question is what a strategy does with up to N shots, because deciding to stop is part of it.
It is not equal spending: the unused shots are neither worked nor given to anyone, and a reviewer that is satisfied too early costs score.
`stopped: 'reviewer'` marks such a run, `shots` and `tokens` say what it used, and `printBenchmarkReport` counts them.

## Who reviews and writes notes

`analystProfile` does, in one completion without tools. Leave `tools` and `model.metadata.maxTurns` out of it: a direct completion refuses them.
Without an `analystProfile`, the worker's profile does, with the same model and instructions and without its tools and turn limit.

## Limits of every comparison here

- A handoff or note is written from the first 7,000 characters it covers: one leg of `relay`, or what a member of `board` did since its last note. Work past that length in one leg or round is not reported.
- The reviewer of `refine` reads the first 1,200 characters of the whole conversation, so after a long first shot it does not see the later ones.
- Models and checks vary. Repeat each task, and compare the strategies task by task.
- A failed worker call lowers a strategy's score. `errors` in the report shows only runs that failed as a whole.
- A review, handoff or note that failed changes the strategy: `refine` ends, `relay` and `board` go on without it. `failedSteps` in the result and in the benchmark cell names each failed step and its reason, and `printBenchmarkReport` warns. Repair the cause before you compare such a run.
