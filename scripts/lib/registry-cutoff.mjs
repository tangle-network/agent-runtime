// Release verifiers install packed archives into scratch consumers that resolve ranges against npm.
// Resolved at whatever moment each step ran, the gate and Publish tested different graphs: 13.0.0's
// release:check passed, cli-agent-registry 0.15.349 (requiring Interface ^5.10.40) reached npm, and
// Publish 47086091656 loaded two Interface copies. Every scratch install now resolves the registry as
// of release/cohort.json's registryCutoff, so Publish installs what the gate installed. A tree that
// needs a newer version fails loudly; moving the cutoff is a cohort change and a new gate.
import { readReleaseCohort } from '../release-cohort.mjs'

/** The cutoff the release cohort names, as an ISO UTC instant. */
export const releaseRegistryCutoff = (cohortPath) => readReleaseCohort(cohortPath).registryCutoff

/** npm resolves only versions published at or before the cutoff; a pin past it fails with ETARGET. */
export const npmCutoffArgs = (cutoff) => ['--before', cutoff]

/** pnpm-workspace.yaml lines. pnpm counts release age in whole minutes from its own clock, so the
 *  floor admits every version published by the cutoff and, at most, those of the following minute. */
export function pnpmCutoffSettings(cutoff, now = Date.now()) {
  const ageMs = now - Date.parse(cutoff)
  if (!Number.isFinite(ageMs)) throw new Error(`registry cutoff is not a time: ${cutoff}`)
  if (ageMs < 0) throw new Error(`registry cutoff ${cutoff} is in the future`)
  return [`minimumReleaseAge: ${Math.floor(ageMs / 60_000)}`, 'minimumReleaseAgeStrict: true']
}
