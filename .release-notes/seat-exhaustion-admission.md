type: patch
---
An authored subscription seat that reports quota exhaustion waits for its declared reset or fresh account admission. When the account service confirms exhaustion without a reset time, Runtime journals an admission recheck. A failed selection can retry the account service without starting another model turn on the exhausted seat.
