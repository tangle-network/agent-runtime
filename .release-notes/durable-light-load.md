type: patch
---
A Worker keeps only the parts of Runtime it imports, so one that runs chat turns through `/durable` no longer starts supervision or agent-eval. Bundlers can now drop unused Runtime modules, and most agent-eval imports name the smallest entry. In Node, `/durable` still loads agent-eval's root; it leaves the rest of agent-eval's campaign code to the first `versions` chain. A process that only runs chat turns loads neither through `/chat-turn`.
