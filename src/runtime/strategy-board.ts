import type { ArtifactHandle, StrategyMessage } from './strategy'
import { defineStrategy } from './strategy-author'

const MEMBERS = 3

const NOTE =
  'Write a short note to teammates who work on the same task in separate copies: what you ' +
  'established, what worked, what failed and why, and what you would try next. State only what the ' +
  'trajectory shows.'

/**
 * Up to three members on separate artifacts who read each other's notes between rounds. `sample`
 * is the same team without the notes, so comparing the two asks whether talking pays. `budget`
 * counts shots over the whole team; members of one round work at the same time. The best artifact
 * any member reached is the result, and a member never sees a score.
 */
export const board = defineStrategy(
  'board',
  async ({ surface, task, budget, shot, consult }) => {
    const members: Array<{
      handle: ArtifactHandle
      messages?: StrategyMessage[]
      note?: string
    }> = []
    const progression: number[] = []
    let completions = 0
    try {
      for (let i = 0; i < Math.min(MEMBERS, budget); i += 1) {
        members.push({ handle: await surface.open(task) })
      }
      for (let left = budget; left > 0; ) {
        const round = members.slice(0, left)
        left -= round.length
        const outs = await Promise.all(
          round.map((member) => {
            const notes = members.flatMap((other, index) =>
              other !== member && other.note ? [`Member ${index + 1}:\n${other.note}`] : [],
            )
            return shot({
              handle: member.handle,
              ...(member.messages ? { messages: member.messages } : {}),
              ...(notes.length > 0
                ? {
                    steer: `Notes from teammates who work on separate copies of this task. Use what helps you and continue on your own copy.\n\n${notes.join('\n\n')}`,
                  }
                : {}),
            })
          }),
        )
        for (const [index, out] of outs.entries()) {
          if (!out) continue
          completions += out.completions
          progression.push(out.score)
          round[index]!.messages = out.messages
        }
        if (left === 0 || outs.some((out) => out !== null && out.score >= 1)) break
        await Promise.all(
          outs.map(async (out, index) => {
            if (!out) return
            const note = await consult(out.messages, NOTE)
            completions += 1
            if (note) round[index]!.note = note
          }),
        )
      }
      const score = Math.max(0, ...progression)
      return { score, resolved: score >= 1, completions, progression, shots: progression.length }
    } finally {
      for (const { handle } of members) await surface.close(handle)
    }
  },
)
