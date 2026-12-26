type: patch
---
`claimsAuthority`, the check `send_mail` runs on a subject and a body, now normalises text before it compares it with the reserved phrases. A message that passes is delivered exactly as it was written.
