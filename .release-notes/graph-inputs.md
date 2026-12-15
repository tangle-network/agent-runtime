type: patch
---
Use inline workspace paths in authored `run_graph` node profiles, including nested map items. Runtime pins each path once per call, returns SHA-256 receipts for each mount, and joins retries while reads are in flight.
