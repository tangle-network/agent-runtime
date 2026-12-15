type: patch
---
Large maps avoid rebuilding the full worker history between settlements. File-backed spawn journals capture a consistent read prefix between local appends and release the write queue before replay.
