type: patch
---

The private store's local budget now counts an object stored while a full offload pass was running. Before, the pass left it out of `localObjects` and `localBytes` until the next full pass, so a host could keep more than `localBudgetBytes`. No stored bytes were lost.
