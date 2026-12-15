type: patch
---
Reading a large SQL run blob with long unescaped strings takes linear time, and writing one through a synchronous SQL driver yields between chunk inserts.
