type: patch
---
A provider's native JSON result may be larger than 1,024 entries in one list or 16,384 characters in one text. Runtime now reads such a result from the receipt's `value_json`. Before, it refused the receipt, and the turn ended without its answer.

Runtime now needs `@tangle-network/agent-interface` 5.10.72 or later.
