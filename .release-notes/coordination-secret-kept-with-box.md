type: patch
---
A provider manager whose settlement keeps its environment (`retainRestorePoint` for the root, or `retainedAtSettlement: 'keep'`) now keeps its stored coordination secret too, so a reopen in the kept environment renews that secret in place and its harness still reaches its coordinator. Runtime used to delete the secret when the manager's drive ended. Sandbox drops a box's proxy grant whose secret was deleted or created again, so the coordinator refused every call from the reopened box.
