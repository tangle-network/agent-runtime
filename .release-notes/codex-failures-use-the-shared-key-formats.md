type: patch
---
The error for a reproducible Codex run that fails now finds credentials with the key formats from `@tangle-network/agent-eval/redaction`, like the rest of Runtime, instead of a list of its own. Only the credential is cut. The text around it stays, so the error still says what went wrong.
