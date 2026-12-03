import {
  prepareSearchFinalEvidence,
  type RunSearchOptions,
  type SearchOpenedEvent,
  type SearchOpening,
  SearchRecorder,
  type SearchRecorderOptions,
} from '@tangle-network/agent-eval/campaign'

export type SearchFinalEvidence = Omit<
  Parameters<typeof prepareSearchFinalEvidence>[0],
  'recorder' | 'claim'
>

type BeforeClaim = NonNullable<RunSearchOptions<unknown>['beforeClaim']>

function finalBinding(header: SearchOpenedEvent | null) {
  if (!header || !('finalEvidence' in header) || header.finalEvidence === undefined) return
  const binding = header.finalEvidence
  if (
    !binding ||
    typeof binding !== 'object' ||
    !('requestId' in binding) ||
    typeof binding.requestId !== 'string' ||
    !('reservationHash' in binding) ||
    typeof binding.reservationHash !== 'string'
  ) {
    throw new Error('The search opening has an invalid final evidence binding')
  }
  return { requestId: binding.requestId, reservationHash: binding.reservationHash }
}

/** Open against the caller's shared ledger on both recorder-bound and callback-era Eval. */
export async function openSearchWithFinalEvidence(
  options: SearchRecorderOptions & { finalEvidence?: SearchFinalEvidence },
  opening: SearchOpening,
  beforeClaim?: BeforeClaim,
) {
  const { finalEvidence, ...recorderOptions } = options
  const previous = (await options.ledger.state()).header
  // Existing callback-era headers must resume byte-for-byte without a new binding.
  const bindAtOpen = finalEvidence && (!previous || finalBinding(previous))
  const recorder = await SearchRecorder.open(bindAtOpen ? options : recorderOptions, opening)
  const opened = await recorder.state()
  const binding = finalBinding(opened.header)
  // Older recorders ignore the option on a fresh search. Inspect the durable header
  // before selecting the exposure hook so exactly one Eval owner records the test.
  const legacyEvidence =
    finalEvidence && !binding
      ? await prepareSearchFinalEvidence({
          ...finalEvidence,
          recorder,
          claim: opening.objective.claim,
        })
      : undefined
  const protectAndObserve: BeforeClaim | undefined = legacyEvidence
    ? async (claim) => {
        await legacyEvidence.beforeClaim(claim)
        await beforeClaim?.(claim)
      }
    : beforeClaim
  return { recorder, opened, binding, legacyEvidence, beforeClaim: protectAndObserve }
}
