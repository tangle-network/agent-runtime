type: patch
---
Runtime now reads what a provider answers when it closes an environment. When the provider says that an agent may still be running, the receipt says `destroyed: false` with that reason and the run ids, and a later release asks again. Before, any close that did not fail counted as destroyed. A provider that answers nothing is read as before.
