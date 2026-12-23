type: patch
---
`runToolLoop`, `streamToolLoop` and the manager's brain loop now run on one tool loop. When a provider refuses a request as longer than the model's context window, the loop shortens the old middle of the conversation and sends that turn again; the first instruction, the latest user message and the latest tool calls with their results stay word for word. No request is shortened before a refusal.
