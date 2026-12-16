type: patch
---
SQL blob writes capture input at admission and yield before decoding a large copy. The writer packs JSON directly into bounded rows, preserving stored bytes and existing record references.
