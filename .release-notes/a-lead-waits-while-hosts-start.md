type: patch
---
A manager or worker now waits for its computer, within its deadline, when Sandbox says that no host is registered yet, that a host agent or the controller is restarting, or that no spare capacity is free. Before, three such answers in a row ended it. A computer already at work still gets three minutes for a restarting host agent. `streamAgentTurn` also accepts a prompt that holds half a character and sends `�` in its place.
