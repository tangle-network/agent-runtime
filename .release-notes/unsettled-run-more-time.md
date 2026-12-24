---
type: patch
---

An operator can give a run that stopped before it settled more time. `supervisePursuit`'s `reopen` with a `budget` used to need a settled run, and a plain resume refuses any changed limit, so a run whose deadline had passed could only settle. On an unsettled run, `reopen.budget` may now lift or extend the recorded deadline, and nothing else: every other limit must equal the recorded one, earlier spend still counts, and a stop already requested is still applied. The `reopened` journal event has no `prior` for such a run.
