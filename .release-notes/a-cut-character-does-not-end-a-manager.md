type: patch
---
A manager no longer ends between two turns because its next prompt holds half a character, such as an emoji cut in two by a length limit. The half becomes `�`, and the turn runs. Before, the run failed with "candidate document must be finite, acyclic RFC 8785 JSON" and its workers' results stayed unread. Comparing two attempts of which only one names platform attachments also says what changed now instead of failing with that sentence.
