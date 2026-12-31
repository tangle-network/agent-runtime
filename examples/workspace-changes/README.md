# Did a worker change its instructions?

The starting files and the settled workspace answer different questions.
Compare two records of the **same workspace and scope** to find changes worth reviewing.
The result describes the files. It cannot tell you who changed them, whether an agent read them,
or whether a new version performed better.

From a built Runtime checkout, choose the command that matches your evidence.

```sh
pnpm exec tsx examples/workspace-changes/compare.ts before.json after.json
pnpm exec tsx examples/workspace-changes/compare.ts --mounts mounts.json after.json
pnpm exec tsx examples/workspace-changes/compare.ts --directories ./initial ./settled
```

- For snapshots, save the `snapshot` field from each [workspace capture](../../src/candidate-execution/workspace-archive-local.ts).
  For isolated memory, use the execution plan’s `material.memory.beforeState` and the
  [run receipt’s `memory` field](../../src/candidate-execution/finalize.ts).
  The command checks the receipt’s starting digest against the first snapshot.
  Match the run’s `executionPlanDigest` to the plan separately. Different runs can start
  with the same files.
- For mounted files, save `result.provenance.mounts` from [one workspace](../../src/runtime/types.ts).
  Use one entry per workspace-relative path. If more than one box contributed to the
  list, use independently scoped records. The list alone does not identify the box.
  The command checks just those paths against a final snapshot. A path absent from the mount list
  may already have existed in the image. Mounts carry no file mode. A settled symbolic link
  gets its own status because its target text cannot establish that the original file survived.
- For two small directories, provide private, stationary copies with the same boundaries.
  Runtime captures both in memory under its [embedded archive limits](../../src/candidate-execution/workspace-archive.ts).
  Use saved snapshots for larger trees. Keep the output outside both directories.

The JSON lists changed paths and fingerprints, including permission changes between snapshots.
`only-before` and `only-after` mean a path appears in just one inventory. Infer removal or
creation only when both captures cover that path completely. For example, a partial export
cannot establish deletion. No changed paths means the compared entries matched, even when
other files were outside the scope. Check the compared count.

The reader checks manifest structure, canonical digest, size and embedded manifest bytes
when present. It does not verify the archive, authenticate the supplied records or fetch
missing artifacts. A missing file, unreadable directory, disabled memory or incompatible
record stops the comparison. Keep snapshots private because they can contain complete files.
The report omits file contents, but paths and hashes can still be sensitive.
