type: patch
---
`environmentPlaces` bounds how many worker environments are open at once across a nested team. Omit it and nothing changes. While another worker waits, a manager that waits for its own workers gives its environment back and continues from a checkpoint, so a team of any depth finishes with one. A place is free only once the provider confirms the environment gone, including after a lost create or delete answer and a restart. `firstPlacementWait: 'until-placed'` lets an execution of a run without a deadline wait for its first machine for as long as the provider has no room.
