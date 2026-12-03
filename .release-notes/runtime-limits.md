type: patch
---
Name 15 per-call bounds as runtime limits a run's caller sets once: `supervise({ runtimeLimits })` or `withRuntimeLimits(limits, fn)` from `/kernel`. `RUNTIME_LIMITS` lists each kebab-case name, unit and default; a value is a number in the name's unit, `'unlimited'`, or `null` for the default. Unset limits keep today's values.
