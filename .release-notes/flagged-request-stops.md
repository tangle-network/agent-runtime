type: patch
---
A driver turn that ends with Sandbox's `model_request_flagged` code stops the run instead of retrying, and a turn's `models_called` frame fills `nativeReportedModels`, so a settlement names every model the turn called.
