type: patch
---
Workspace capture refuses, before persisting any artifact, an archive whose encoded bytes plus decoded entry bytes exceed `maxArchiveBytes` and reports the required byte limit, so a reference can no longer be published that its own restore rejects. Restoring a staged index reuses blobs the bundled Git objects already provide and writes only staged bytes Git does not know, so a clean workspace restores without one Git process per file.
