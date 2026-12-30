import type { StrategyStop } from './strategy'
import { defineStrategy } from './strategy-author'

const HANDOFF =
  'You are leaving this task, and a new worker continues on the same artifact without seeing your ' +
  'conversation. Write the handoff: what is done and confirmed, what is unfinished, what was tried ' +
  'and failed, and the next step. State only what the trajectory shows.'

/**
 * One artifact, a new worker every leg. Each leg starts a fresh conversation on the work its
 * predecessors left, with a written handoff instead of their history. `refine` keeps the work in
 * one conversation. Both are scored on the artifact they leave, but `refine` may stop when its
 * reviewer is satisfied and its reviewer steers, where a handoff reports: docs/strategies.md says
 * what the comparison can answer. A leg that fails leaves the artifact and the last handoff to
 * the next.
 */
export const relay = defineStrategy(
  'relay',
  async ({ surface, task, budget, shot, consult }) => {
    const handle = await surface.open(task)
    const progression: number[] = []
    let completions = 0
    let steer: string | undefined
    let shots = 0
    let stopped: StrategyStop = 'budget'
    try {
      while (shots < budget) {
        shots += 1
        const out = await shot({ handle, ...(steer ? { steer } : {}) })
        if (!out) continue
        completions += out.completions
        progression.push(out.score)
        if (out.score >= 1) {
          stopped = 'solved'
          break
        }
        if (shots === budget) break
        const note = await consult(out.messages, HANDOFF)
        completions += 1
        steer =
          'Another worker has already worked on this artifact. Inspect its current state before you ' +
          `change it.${note ? `\n\nTheir handoff:\n${note}` : ' They left no handoff.'}`
      }
      const score = progression.at(-1) ?? 0
      return { score, resolved: score >= 1, completions, progression, shots, stopped }
    } finally {
      await surface.close(handle)
    }
  },
  { scoring: 'final' },
)
