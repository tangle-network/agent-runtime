type: patch
---
`spawn_worker` and `run_graph` read a file inside the manager's workspace however its path is written: absolute, `~/`, relative to the workspace root, or relative to the one top-level folder that holds it. A binary file under `resources.files` arrives as `<path>.b64` with the restore command in the child's instructions. Paths outside the workspace stay refused, and a refusal names every bad file and the call that works. `environmentReader` takes the environment's `exec`; without it only root-relative text paths resolve.
