type: patch
---
Runtime now counts a provider's answer to a close that comes after Runtime stopped waiting for it. When that answer says that an agent may still be running, a later release keeps the environment at `destroyed: false`, also when the provider no longer finds it. Before, the late answer was lost, and the later release could report `destroyed: true`.
