type: patch
---
Supervised drivers now share live usage across nested grants. Measured worker tokens consume their reservation as they arrive and stop active drivers at the team limit. Settlement replaces the in-flight charge. Executors that report only at completion can still exceed their grant before Runtime receives a measurement.
