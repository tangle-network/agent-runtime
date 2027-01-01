type: patch
---
A worker that was to go on in an earlier worker's environment and is cancelled after a restart, before it entered it, leaves that environment to the earlier worker again, with and without `environmentPlaces`. The environment stays when nothing proves that its work was saved. Otherwise it is deleted and the release is recorded under the earlier worker. Since the unreleased change that calls finished workers back, it was deleted without the check and without a record.
A manager whose checkpoints the provider refused at its snapshot limit no longer leaves its environment behind when it ends. The refusal and a lookup that finds no checkpoint prove that none was made.
