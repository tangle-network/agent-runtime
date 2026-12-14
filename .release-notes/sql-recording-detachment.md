type: patch
---
SQL recording writes serialize large containers in pieces and publish the verified JSON bytes directly. Reads return private copies and share immutable strings. A SQL result blob that contains a view of a SharedArrayBuffer is refused, because its bytes can still change after the write is admitted.
