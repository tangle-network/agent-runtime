type: patch
---
A run whose lead threw while every worker was already down now settles `driver-failed` with the lead's error. It settled `all-children-down`, and the error was missing from the result. A lead that ends without throwing keeps `all-children-down`.
