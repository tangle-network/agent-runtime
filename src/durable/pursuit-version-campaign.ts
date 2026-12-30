/**
 * What a version chain runs from agent-eval's campaign entry. The chain imports this module only
 * when it starts, so `/durable` does not load it, and a bundler keeps these names instead of the
 * whole entry, which an `import()` of the package itself would keep.
 */
export {
  developmentClaim,
  incumbent,
  openSearchLedger,
  parseSearchLedgerLine,
  runSearch,
  SearchRecorder,
  uniform,
} from '@tangle-network/agent-eval/campaign'
