import { ValidationError } from './errors'
import { jsonDataProblem } from './json-data-problem'

/** Refuse anything but plain JSON data (see `jsonDataProblem`), naming `context`. */
export function assertJsonData(value: unknown, context: string): void {
  const problem = jsonDataProblem(value)
  if (problem !== undefined) throw new ValidationError(`${context}: ${problem}`)
}
