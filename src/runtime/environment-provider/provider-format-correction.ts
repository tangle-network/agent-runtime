import { recordValue } from '../../record-value'

/** Journal the correction as its own input so reattaching that invocation cannot start another correction. */
export function formatCorrection(originalTask: unknown, error: string) {
  return {
    kind: 'provider-final-json-correction' as const,
    originalTask,
    prompt: `${error}. Restate the outcome of your preceding work as exactly one JSON value in the requested format. Use only already observed results. If the work failed, report that failure. Do not use tools.`,
  }
}

export function isFormatCorrection(task: unknown): task is ReturnType<typeof formatCorrection> {
  const value = recordValue(task)
  return (
    value?.kind === 'provider-final-json-correction' &&
    'originalTask' in value &&
    typeof value.prompt === 'string'
  )
}
