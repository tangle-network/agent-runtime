type: patch
---
SQL recording reads copy verified JSON in slices. Large writes can decode and verify their captured input on the durable writer thread while the workflow service handles other requests.
