type: patch
---

A long lead turn now saves. Runtime wrote a finished turn as one string, and JavaScript refuses a string over about 537 million characters, so a turn that streamed more than about 210 MB failed at its last step with "Invalid string length". `FileResultBlobStore` now writes and reads a result in pieces, the stream file is written in bounded pieces, and a turn's copies share their text, so a 680 MB turn saves within Node's default heap. Records already on disk still open, and a run that failed this way can be resumed. A failure record now also carries the error's stack.
