type: patch
---
A Worker keeps only the parts of Runtime it imports, so one that runs chat turns through `/durable` no longer starts supervision or agent-eval. Bundlers can now drop unused Runtime modules, `/durable` loads agent-eval's campaign code only when a `versions` chain runs, and other agent-eval imports name the smallest entry. For the same drop inside agent-eval, install the agent-eval release that declares it has no import-time side effects.
