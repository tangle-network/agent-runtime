type: patch
---
Journal adapters can use an optional `{ forNode }` read hint. The file and memory classes keep their one-argument `loadTree(root)` API, including when used as callbacks.
