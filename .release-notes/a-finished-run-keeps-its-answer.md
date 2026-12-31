type: patch
---
A finished run no longer turns into `no-winner` because its coordination secret could not be deleted at the end. Runtime tries the delete again for at most 5 seconds, then returns the answer and names the secret in the new field `secretsLeft`, with the provider, its name and the reason. The value opens nothing any more.
