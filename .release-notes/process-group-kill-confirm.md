type: patch
---
Local harness runs, Codex execution evidence, worktree commands and command profile trainers now wait up to 10 s, not 1 s, for a SIGKILLed process group to disappear before they fail with `process group … survived SIGKILL`. A killed member stays visible until its reaper collects it, and on a loaded host those runs failed although every process was already dead. On Linux that error now lists each remaining member's pid, state and parent.
