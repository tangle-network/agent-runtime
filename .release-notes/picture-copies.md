type: patch
---

17.0.0 stored a picture in a tool's answer once, but replaced only one of the three copies the Tangle provider sends (`data`), so the turn and the root stream still held it whole in `normalized` and `providerEvent`. All three now name the stored picture.
