type: patch
---
Runtime uses the installed Sandbox SDK’s backend registry when creating workers and planners. Profiles can select Grok, Cursor, Nanocode and Exo when the SDK supports them. A conflicting backend override still fails before creation.
