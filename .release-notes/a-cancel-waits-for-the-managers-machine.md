type: patch
---
The receipt of a cancelled manager with a cloud machine of its own said `applied` as soon as the manager had settled, also when the provider had not yet deleted the machine or refused to. It now stays `requested` until the provider confirms that the manager has stopped, and says `machineMayRemain: true` until the machine is released, for example while the provider keeps it under a retention hold. The cancel file in the run directory becomes `cancelled` at the same moment. The end is stored even if nobody reads the receipt again, so a restart no longer turns it into `unknown`.
