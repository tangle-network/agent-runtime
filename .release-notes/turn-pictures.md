type: patch
---

A picture in a tool result is now stored once. Runtime kept each picture as base64 text in the memory of the turn, in `root-stream.jsonl` or the node's stream, and in the finished result, so a lead that looks at screenshots all day filled its supervisor's memory. The text now goes to the run's blob store, and the event holds `runtime-blob:sha256:<hex>` in the same field; `FileResultBlobStore.get('sha256:<hex>')` answers the text. This covers base64 of 8,192 characters or more inside a tool call; an agent's own text never changes. When a restarted supervisor is sent a running turn from its start, the stream file no longer takes a second copy of tool calls and results it already holds. Older records are read as before.
