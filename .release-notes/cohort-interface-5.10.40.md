type: patch
---
Runtime qualifies against Interface 5.10.40 and Sandbox 1.0.813. 13.0.0 was tagged but never reached npm: between its gate and Publish, cli-agent-registry 0.15.349 published with Interface ^5.10.40, and Publish refused the second Interface copy. Release verifiers now resolve npm as of the cohort's registry cutoff, so Publish installs what the gate installed.
