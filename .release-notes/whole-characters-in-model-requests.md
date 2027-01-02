type: patch
---
Emoji stay whole when Runtime shortens a long text, such as a tool result, for a model. A request to the Router or a Bridge replaces half a character with `�`, because strict model APIs refuse a request that holds one.
