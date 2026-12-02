type: patch
---
Confirming a released box now asks the provider for one request per lookup (`retry: { attempts: 1 }`), so each 503 and its Retry-After reach Runtime's own bounded wait instead of being absorbed by the Sandbox SDK's retry. Requires `@tangle-network/agent-interface` 5.10.37 and `@tangle-network/sandbox` 1.0.780; a Tangle provider older than 5.0.24 refuses the `retry` option.
