type: patch
---
Managers drain child results in publication order without rescanning the whole team or attaching another listener to every unfinished worker on every read. Waiting readers can resume after an empty batch, and each result still waits for its journal acknowledgement.
