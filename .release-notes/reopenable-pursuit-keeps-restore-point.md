type: patch
---
A settled pursuit can now be reopened with its workspace: `supervisePursuit` and `superviseGraphPursuit` settle with the new `retainedAtSettlement: 'reopen'` by default, which still releases every child environment and superseded checkpoint but keeps the root owner's newest workspace checkpoint and the environment it was taken from, so `reopen` continues there (or in a new environment created from that checkpoint) instead of starting empty or failing on a checkpoint the settlement deleted. Pass `retainedAtSettlement: 'release'` for a pursuit nobody will reopen.
