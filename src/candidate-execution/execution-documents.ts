import {
  agentCandidateExecutionPlanEvidenceSchema,
  agentCandidateExecutionPlanMaterialSchema,
  agentCandidateMaterializationReceiptSchema,
  agentCandidateSearchExecutionPlanEvidenceSchema,
  agentCandidateSearchExecutionPlanMaterialSchema,
  agentCandidateSearchMaterializationReceiptSchema,
} from '@tangle-network/agent-interface'

function hasKind(input: unknown, kind: string): boolean {
  return !!input && typeof input === 'object' && 'kind' in input && input.kind === kind
}

export function parseProtectedExecutionPlanMaterial(input: unknown) {
  return hasKind(input, 'agent-candidate-search-execution-plan-material-v1')
    ? agentCandidateSearchExecutionPlanMaterialSchema.parse(input)
    : agentCandidateExecutionPlanMaterialSchema.parse(input)
}

export function parseProtectedExecutionPlanEvidence(input: unknown) {
  return hasKind(input, 'agent-candidate-search-execution-plan-v1')
    ? agentCandidateSearchExecutionPlanEvidenceSchema.parse(input)
    : agentCandidateExecutionPlanEvidenceSchema.parse(input)
}

export function parseProtectedMaterializationReceipt(input: unknown) {
  return hasKind(input, 'agent-candidate-search-materialization-v1')
    ? agentCandidateSearchMaterializationReceiptSchema.parse(input)
    : agentCandidateMaterializationReceiptSchema.parse(input)
}
