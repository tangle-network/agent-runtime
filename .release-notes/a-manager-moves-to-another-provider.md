type: patch
---
A manager whose seats run on two environment providers now goes on at the second one when the first seat reaches its usage limit. Before, the run ended there, because the first provider still held its coordination credential and its name was fixed for the run. The manager starts at the second provider without its files and is told so. Its coordination secret at the first provider is deleted at the move. A checkpoint or environment that stays there is named in the run's `teardownUnconfirmed`, because the second provider cannot delete it.
