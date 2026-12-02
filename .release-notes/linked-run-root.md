type: patch
---
A run root that is one symbolic link into a placement directory named by `AGENT_RUNTIME_LINKED_RUN_ROOTS` (a path-delimiter list) is now accepted, so a host can keep a live run's directory on another disk (disco #4443 places it on the root NVMe). Every link below the run root is still refused, and with the setting unset or empty every linked run root is refused as before.
