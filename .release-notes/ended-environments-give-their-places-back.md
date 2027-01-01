type: patch
---
With `environmentPlaces`, a worker that was to go on in an earlier worker's environment and was cancelled after a restart, before it entered it, gives that environment back to the earlier worker again. Its release is recorded there, and an environment that holds the only copy of saved work stays. Since the unreleased change that calls finished workers back, it was deleted without either.
A manager whose checkpoints the provider refused at its snapshot limit no longer leaves its environment behind when it ends. The refusal and a lookup that finds no checkpoint prove that none was made.
