type: patch
---
`createFencedSqlRunContext` stores result blobs over 64 Ki characters out of line in `<prefix>_blobs`, one bounded INSERT per 128 Ki-character chunk, and parses them only when read, in time slices. Loading and replaying a run with large transcripts no longer holds the event loop for hundreds of milliseconds per record. Existing inline blob records still load. A deployment that creates Runtime's tables itself must add `<prefix>_blobs (run_id TEXT, digest TEXT, char_start INTEGER, data TEXT, PRIMARY KEY (run_id, digest, char_start))`.
A Runtime before this release cannot read a run that holds an out-of-line blob record, so roll a deployment back only to a release that has this change.
