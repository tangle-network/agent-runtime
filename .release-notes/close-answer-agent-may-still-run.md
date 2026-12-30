type: patch
---
Runtime now reads what a provider answers when it closes an environment. When the provider says that an agent may still be running, the receipt says `destroyed: false` with that reason and the run ids, and a later release asks again. Once the agent has had 15 seconds to stop, an answer that still proves nothing is the last: the end of the run records the environment as unconfirmed instead of asking for its whole confirm window. A lost connection is no answer, so it is asked again. Before, any close that did not fail counted as destroyed. A provider that answers nothing is read as before.

Runtime remembers such an answer for as long as its process runs: that the environment is no longer found, or answers nothing when it is looked up again, does not turn it into destroyed. Still open: after a restart Runtime does not read the earlier teardown record (`destroyed: false`, with the runs) before it releases, so a missing environment counts as destroyed there.
