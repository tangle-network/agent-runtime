type: patch
---
Large maps and routed flows now look up individual workers directly and skip unused per-item capacity reports. The in-memory spawn journal reads each worker's history without scanning its siblings.
