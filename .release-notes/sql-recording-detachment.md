type: patch
---
SQL recording writes serialize large containers in pieces and publish the verified JSON bytes directly. Reads return private copies and share immutable strings.
