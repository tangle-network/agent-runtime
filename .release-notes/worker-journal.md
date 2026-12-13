type: patch
---
Starting and settling many workers reads only their own records from an indexed file journal. SQL and in-memory runs can also avoid copying unrelated workers' events. Existing journal implementations need no change. Journals refuse a second spawn for the same node in one tree so replay cannot overwrite its grant.
