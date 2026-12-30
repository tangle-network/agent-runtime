import { defineStrategy } from './strategy-author'

const HANDOFF =
  'You are leaving this task, and a new worker continues on the same artifact without seeing your ' +
  'conversation. Write the handoff: what is done and confirmed, what is unfinished, what was tried ' +
  'and failed, and the next step. State only what the trajectory shows.'

/**
 * One artifact, a new worker every leg. Each leg starts a fresh conversation on the work its
 * predecessors left, with a written handoff instead of their history. `refine` is the same work
 * kept in one conversation, so comparing the two asks whether a fresh context pays for what the
 * handoff loses. A leg that fails leaves the artifact and the last handoff to the next.
 */
export const relay = defineStrategy(
  'relay',
  async ({ surface, task, budget, shot, consult }) => {
    const handle = await surface.open(task)
    const progression: number[] = []
    let completions = 0
    let steer: string | undefined
    try {
      for (let leg = 1; leg <= budget; leg += 1) {
        const out = await shot({ handle, ...(steer ? { steer } : {}) })
        if (!out) continue
        completions += out.completions
        progression.push(out.score)
        if (out.score >= 1 || leg === budget) break
        const note = await consult(out.messages, HANDOFF)
        completions += 1
        steer =
          'Another worker has already worked on this artifact. Inspect its current state before you ' +
          `change it.${note ? `\n\nTheir handoff:\n${note}` : ' They left no handoff.'}`
      }
      const score = Math.max(0, ...progression)
      return { score, resolved: score >= 1, completions, progression, shots: progression.length }
    } finally {
      await surface.close(handle)
    }
  },
)
