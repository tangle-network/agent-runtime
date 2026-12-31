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
  A saved isolated memory receipt can stand in for the second snapshot. The command checks
  its starting digest against the first snapshot. Multiple runs can start with the same digest.
- For mounted files, save `result.provenance.mounts` from [one workspace](../../src/runtime/types.ts).
  Use one entry per workspace-relative path. Separate boxes and repeated writes before comparing.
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
