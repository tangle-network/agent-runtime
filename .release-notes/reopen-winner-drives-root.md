type: patch
---
A reopened run whose root won drives its root again. The reopen no longer restores the earlier generation's accepted `submit_result` as the new generation's terminal fact, which ended the reopened root with no turn and the error "resumed scope owner did not re-attest its prior materialization before execution". A submission accepted after the reopen is still restored after a crash.
