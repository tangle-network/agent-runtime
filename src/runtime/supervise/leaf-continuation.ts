/** What a leaf is told when it continues after a refused turn. The session carries its
 *  conversation and the environment its files, so the instruction names neither the provider nor
 *  the refusal: a director told the details of a provider failure spent its children probing the
 *  infrastructure (discovery-lab AGENTS.md). */
export const LEAF_CONTINUATION_TASK =
  'Your previous turn was interrupted before it finished. This is the same task in the same ' +
  'session: your conversation so far and the files in your workspace are where you left them. ' +
  'Continue from where you stopped. Do not start over.'

/** What begins the next turn of a leaf whose computer its provider rebuilt while it waited. */
export const REBUILT_COMPUTER_NOTICE =
  'Your computer was rebuilt from a backup, so files outside your home directory, such as ' +
  'installed system packages, may be missing.'
