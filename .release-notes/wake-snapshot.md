type: patch
---
Managers count live workers from one tree snapshot per wake. Seat recovery and worker cancellation also reuse the same snapshot within each lookup.
