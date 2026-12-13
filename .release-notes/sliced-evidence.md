type: patch
---
Give other requests and lease renewals time to run while saving and reopening large execution recordings. SQL now detaches each submitted blob once and still checks its address before and after serialization.
