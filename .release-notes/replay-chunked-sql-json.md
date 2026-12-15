type: patch
---
SQL replay parses verified chunks directly, avoiding a second full-size allocation for the serialized transcript. Legacy inline records use the same reader.
