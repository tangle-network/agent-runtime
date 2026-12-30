type: patch
---
A manager no longer ends when news of a worker holds half a character, such as an emoji cut in two before Runtime received it. The half becomes `�` and the news arrives. Before, the run failed with "candidate document must be finite, acyclic RFC 8785 JSON" while it recorded the news, and its workers' results stayed unread. News with nothing to replace arrives unchanged, also when it contains itself or is deeply nested.
