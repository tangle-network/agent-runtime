type: patch
---
SearchSpec message channels now allow unlimited send attempts per worker by default. Pass a positive integer as `inputs.peerMailSends` to cap attempts for a run.
