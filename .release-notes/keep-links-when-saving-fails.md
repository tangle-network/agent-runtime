type: patch
---

A run that stops because its records could not be saved now keeps every manager's coordination credential, so a nested manager's kept box can hand in and hire again once the run resumes. Before, only the root's credential survived. A resumed run also stores that credential with the lifetime of its own deadline, or none, instead of the lifetime the first process stored. A spawn whose record cannot be saved no longer raises an unhandled rejection in the supervising process.
