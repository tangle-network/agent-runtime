---
type: patch
---
`firstPlacementWait: 'until-placed'` on a provider backend lets an execution of a run without a deadline wait for its first machine for as long as the provider has no room. It asks again under the same create key with growing pauses until the run is cancelled or the worker withdrawn. Every other wait keeps its bound, and without the setting nothing changes.
