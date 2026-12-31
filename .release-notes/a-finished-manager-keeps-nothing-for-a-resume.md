type: patch
---
Under `retainedAtSettlement: 'keep'`, a provider could refuse to release the environment of a worker whose manager had finished. `teardownUnconfirmed` then listed it as kept for a resume, although no resume goes back into a finished manager, and Runtime did not ask again. It is now listed under `environments`, and the end of the run asks again within `teardownConfirmMs`. The workers of a manager that broke off are still kept for the resume.
