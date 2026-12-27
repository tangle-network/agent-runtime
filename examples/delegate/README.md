# Check the file a worker writes

An agent says it finished. Can your app use the result? In this example a supervisor asks a worker to write `hello` to `out.txt`. The worker can reply `DONE`, but the [completion check](./shared.ts) reads the file itself. A missing file or a different word fails the check.

## Try the local example first

From the repository root, install the dependencies, build the package and run the [scripted example](../quickstart/minimal.ts).

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm tsx examples/quickstart/minimal.ts
```

Look for `decision: done` after one iteration. The worker returns a fixed release note in memory. This checks your setup without a Router key or a model charge.

## Delegate the file to a model

This step uses **paid model calls**. The [example](./delegate.ts) uses the Router for both the supervisor and the worker. Check the [default model and current rates](https://router.tangle.tools/deepseek/deepseek-v4.1-flash?utm_source=gh-runtime-delegate&utm_medium=referral&utm_campaign=first-request) and your [credit balance](https://id.tangle.tools/app/billing) first.

Create a [Router key](https://id.tangle.tools/app/keys) and set `TANGLE_API_KEY` in the process environment using your secret manager. Run this from the same checkout.

```bash
pnpm tsx examples/delegate/delegate.ts
```

The example gives the worker a `write_file` tool and a fresh temporary directory. It sets a [run budget](./delegate.ts) of 40 iterations, 200,000 tokens and $0.50. The runtime checks this budget as the job runs. The actual charge depends on the model calls.

- **`result.kind`** tells you whether the run found a `winner`. For `no-winner`, read the printed reason before retrying. Model calls can still cost money.
- **`file`** shows the contents and the exact path to inspect. The check trims surrounding whitespace and compares the rest to `hello`, case sensitive.
- **`spentTotal`** shows the run's recorded usage, including work that did not produce a winner. See how to check [a Router charge](https://router.tangle.tools/docs/quickstart#make-your-first-request).

## Use the same check in your app

For an invoice export, give the worker a destination file and a list of invoices. Have your code parse the CSV, check every invoice ID against the input, and reconcile the total before releasing the file. Put those tests in `deliverable.check`. Keep the worker's reply for the log.

To change the models, set `WORKER_MODEL` and, optionally, `BRAIN_MODEL` for the supervisor. The supervisor uses the worker's model by default. `MODEL` overrides both settings. See [the shared defaults](./shared.ts) and [the test](../../tests/delegate-example.test.ts). The live test also makes paid calls if `TANGLE_API_KEY` is set.
