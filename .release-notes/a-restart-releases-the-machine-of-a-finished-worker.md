type: patch
---
A resumed run deletes the cloud machine of a worker whose result was saved just before the earlier process died. The worker was settled by that result, and its machine kept running until somebody deleted it. The same holds for a worker that ended over its budget, whose machine the earlier process held for a larger one. A machine that is kept on purpose, with its files or as the only copy of a workspace, stays. One that the provider does not delete is named in `teardownUnconfirmed`.
