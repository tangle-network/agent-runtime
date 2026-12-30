type: patch
---
A run whose result holds half a character, such as a failure text cut inside an emoji, keeps its `result.json`. The half becomes `�`. Before, the run settled and its record could not be written: "candidate document must be finite, acyclic RFC 8785 JSON".
