type: patch
---
`runToolLoop`, `streamToolLoop` and the manager's brain loop now run on one tool loop. When a provider, or Tangle Router passing on its message, refuses a request as longer than the model's context window, the loop shortens the old middle of the conversation and sends that turn again; the first instruction, the latest user message and the latest tool calls with their results stay word for word. No request is shortened before a refusal. Each shortening is reported: `historyShortened` on the next `event` step of `streamToolLoop` and on the `ToolLoopResult` of `runToolLoop`.
