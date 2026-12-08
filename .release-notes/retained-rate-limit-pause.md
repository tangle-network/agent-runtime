type: patch
---
Pause retained observation on provider rate limits (HTTP 429 / rate-limit codes) inside the capacity window, then re-read the same execution instead of settling RETAINED_RESULT_READ_FAILED (#2787).
