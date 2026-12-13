type: patch
---
Idle worker controls check their request inboxes without replaying the spawn journal. Cancellation tracking still reads the full committed history on first use and follows late descendant settlements.
