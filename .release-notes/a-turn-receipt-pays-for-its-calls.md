type: patch
---
A bill for a whole turn now keeps a dollar limit open. Claude Code and OpenCode report every model call without a price, and the Sandbox then states the turn's real charge on `result` and `done` with `costProvenance: 'billing-receipt'`. Runtime counted that charge, but in two places it still called the cost of the turn unknown, so a team with `maxUsd` could start no further worker:

- A worker on a provider with retained control, when the exact result read at the end repeated the same cost without the mark.
- A worker on a Sandbox client, `sumSandboxUsage`, and a box turn read by `streamObservedAgentTurn`, as soon as one call came without a price.

The marked total now pays for every earlier call of its own turn, and counts once however often it is repeated. A total without a mark, a catalog price, a total that says `costKnown: false`, and a turn that ends without its bill stay unknown. Token counts do not change.
