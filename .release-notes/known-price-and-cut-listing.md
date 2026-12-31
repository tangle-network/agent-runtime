type: patch
---
A turn's price and its token count are now known or unknown separately. A turn whose end carries a complete charge keeps that price when its token count is incomplete, and the count stays a floor with `tokensKnown: false`. A cumulative receipt that disagrees with earlier usage puts in doubt only the part that disagrees, tokens or dollars. An environment transcript whose file listing was cut at 1,000 files no longer reads as a complete native session.
