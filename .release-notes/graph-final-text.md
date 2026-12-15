type: patch
---
A retained provider profile with `outputText: true` delivers its final assistant message in `content`. This preserves multiline text, fences and embedded JSON after tool use. Empty answers, incomplete streams and failed native turns remain failures.
