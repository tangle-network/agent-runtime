type: patch
---
Supervised runs honor a provider’s full quota reset or Retry-After during a budget pause and when the coordinator reopens a recorded wait. A steer can wake the remaining budget wait after the provider reset. A recorded retry ceiling survives a coordinator crash. An operator reopen renews the allowance for the stopped cause.
