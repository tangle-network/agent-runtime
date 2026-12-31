type: patch
---
The receipt of a cancelled manager with a cloud machine of its own said `applied` as soon as the manager had settled, also when the provider had not yet deleted the machine or refused to. It now stays `requested` until the machine is released, as `docs/stored-graphs.md` describes. The cancel file in the run directory follows the same rule.
