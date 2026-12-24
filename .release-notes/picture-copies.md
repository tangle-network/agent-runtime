type: patch
---

A picture in a tool's answer is stored once per run, whichever way the provider repeats it. The Tangle provider hands each event over three times (`data`, normalized, and as it came). 17.0.0 replaced only the first copy with the stored picture's name, so the turn and `root-stream.jsonl` still held the whole picture and, on real turns, its note on pictures saved almost no memory.
