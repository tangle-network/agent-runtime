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

With several artifacts, both rules let the check choose the best.
`structuralRollout` therefore reports its best candidate, not the one its own visible checks selected.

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

## Limits of every comparison here

- A handoff or note is written from the first 7,000 characters it covers: one leg of `relay`, or what a member of `board` did since its last note. Work past that length in one leg or round is not reported.
- The reviewer of `refine` reads the first 1,200 characters of the whole conversation, so after a long first shot it does not see the later ones.
- Models and checks vary. Repeat each task, and compare the strategies task by task.
- A failed worker call lowers a strategy's score. `errors` in the report shows only runs that failed as a whole.
