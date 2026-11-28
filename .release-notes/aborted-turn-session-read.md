type: patch
---
A turn the caller aborts now reads its harness session before its environment is destroyed. The failure path used to pass the turn's own signal to the session read. The abort had already fired that signal, so the environment's `exec` refused the listing at once and the evidence row recorded `enumeration-failed`, even while the box still answered. The read now runs under its own bound when the source signal is already aborted, as the native capture path already does.
