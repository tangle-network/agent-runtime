type: patch
---
`observe_agent` now skips live event history when a worker read explicitly sets `events: false` without a cursor. The response marks events as omitted and keeps progress, output and settlement evidence. Default and cursor reads are unchanged.
