type: patch
---
Under `retainedAtSettlement: 'keep'`, a provider could refuse to release the environment of a manager that had finished, or of one of its workers. `teardownUnconfirmed` then listed the worker's environment as kept for a resume, although no resume goes back into a finished manager, and Runtime did not ask again for either. Both are now listed under `environments`, and the end of the run asks again within `teardownConfirmMs`, also when the finished manager worked for one that broke off. The workers of a manager that broke off are still kept for the resume.
