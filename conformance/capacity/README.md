# Measure concurrent progress from retained observations

Did the target number of workers make progress together, and did they leave usable results?
The reader runs only when invoked. It reads local files without credentials, worker launches or network calls.

## Try it in a source checkout

```sh
folder=$(mktemp -d)/example
node conformance/capacity/example.mjs "$folder"
node scripts/assess-capacity.mjs "$folder"
```

The [synthetic example](example.mjs) produces a root, a child and a grandchild.
All three show new assistant work between seconds 3 and 18. Expect a peak of 3,
15,000 ms at target and 3 retained outputs. Change one example output and rerun.
The peak stays 3 but the verdict fails because the saved bytes no longer match their receipt.

## Use your own evidence

```sh
pnpm capacity:assess --plan /path/to/bundle
pnpm capacity:assess /path/to/bundle
pnpm capacity:assess /path/to/bundle early/observation.json final/observation.json
```

Use one trusted directory containing the following files. All paths, including receipt paths,
resolve from that directory and must stay inside it. For older exports with absolute paths,
use the original common root or rebase the receipt paths in a working copy. Preserve the originals.

- `contract.json` freezes the registered run and frontier IDs, profile, resource limits,
  assessment window, minimum recursive depth and required overlap. This reader supports
  full-capacity cohorts on subscriptions with no paid fallback. Recovery trials are separate.
- `capacity.json` records the configured placement, account, subscription and Runtime
  ceilings for that resource shape. Each needs its source and time. The plan takes the
  smallest known ceiling including the authorized budget. Missing or stale evidence leaves
  the target unknown.
- `observation.json` holds the SHA-256 of the compact JSON contract in its original key
  order, observation time, enumeration status, attempts and samples. For separate snapshots,
  supply all filenames. The newest supplies the cumulative attempts. All samples and
  observation errors count. Use the [example writer](example.mjs) as the input reference.
- Keep the output bytes, final session and two or more native snapshots per execution.
  Each receipt needs a path, byte count and SHA-256. The reader recomputes progress from
  assistant messages and checks the session, execution, model and turn against admission.
  A pair of complete running samples must show growth. The gap between reads estimates
  concurrent progress. It cannot prove uninterrupted activity, hardware saturation or quality.

Read `capacity.productivePeak`, `capacity.longestAtTargetMs`, `recursion.maxDepth` and
`logicalRuns.retained` together. A logical worker counts once across retries.
Exit 0 means the supplied evidence passed. Exit 1 reports a failed requirement.
Exit 2 indicates incomplete evidence or unreadable inputs. Check `failures` and `unknown`
even when the observed peak is high. The reader verifies the supplied records against
one another. It cannot independently authenticate their source or recover missing observations.
