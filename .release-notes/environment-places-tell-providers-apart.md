type: patch
---
`environmentPlaces` tells environments of different providers apart when their ids are the same. Before, a run that resumed could count one of them for both and open more than its bound. A worker that waits for the place of a manager whose workers were never taken back is now told why that place is kept.
