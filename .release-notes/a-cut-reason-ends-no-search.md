type: patch
---
`runStrategyEvolution` no longer ends the whole search when the error of one proposed strategy is empty, or has a space at the point where it is cut to 300 characters. That strategy is refused, and the search goes on.
