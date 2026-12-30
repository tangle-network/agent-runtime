import { ValidationError } from '../errors'
import type { ArtifactHandle, StrategyMessage, StrategyStop } from './strategy'
import { defineStrategy, harnessScoredStrategy, type Strategy } from './strategy-author'

const NOTE =
  'Write a short note to teammates who work on the same task in separate copies: what you ' +
  'established, what worked, what failed and why, and what you would try next. State only what the ' +
  'trajectory shows.'

const CONTINUE = 'Continue the task on your own copy.'

export interface BoardOptions {
  /** Members, each with an artifact and a conversation of its own: an integer from 2, default 3.
   *  The budget must be larger, or nobody gets a second shot in which to read a note. */
  members?: number
  /** `false` is the control: the same members, rounds and conversations, and nobody writes or
   *  reads a note. Default `true`. */
  notes?: boolean
}

/**
 * Members on separate artifacts who read each other's notes between rounds. `budget` counts shots
 * over the whole team; members of one round work at the same time. The best artifact at the end is
 * the result, and a member never sees a score. Compare `board()` with `board({ notes: false })` to
 * ask whether the notes help: `sample` also differs in depth, because it never continues a
 * conversation. The name holds the options, so several boards fit in one benchmark.
 */
export function board(options: BoardOptions = {}): Strategy {
  const { members: size = 3, notes: talk = true } = options
  if (!Number.isInteger(size) || size < 2) {
    throw new ValidationError(`board: members must be an integer from 2, got ${size}`)
  }
  const strategy = defineStrategy(
    `board-${size}${talk ? '' : '-no-notes'}`,
    async ({ surface, task, budget, shot, consult }) => {
      const members: Array<{
        handle: ArtifactHandle
        messages?: StrategyMessage[]
        note?: string
        /** Messages its notes already cover. */
        noted: number
      }> = []
      const progression: number[] = []
      let completions = 0
      let left = budget
      let stopped: StrategyStop = 'budget'
      try {
        for (let i = 0; i < size; i += 1) {
          members.push({ handle: await surface.open(task), noted: 0 })
        }
        while (left > 0) {
          const first = left === budget
          const round = members.slice(0, left)
          left -= round.length
          const outs = await Promise.all(
            round.map((member) => {
              const notes = members.flatMap((other, index) =>
                other !== member && other.note ? [`Member ${index + 1}:\n${other.note}`] : [],
              )
              const heard =
                notes.length > 0
                  ? `Notes from teammates who work on separate copies of this task. Use what helps you.\n\n${notes.join('\n\n')}\n\n`
                  : ''
              return shot({
                handle: member.handle,
                ...(member.messages ? { messages: member.messages } : {}),
                ...(first ? {} : { steer: heard + CONTINUE }),
              })
            }),
          )
          for (const [index, out] of outs.entries()) {
            if (!out) continue
            completions += out.completions
            progression.push(out.score)
            round[index]!.messages = out.messages
          }
          if (outs.some((out) => out !== null && out.score >= 1)) {
            stopped = 'solved'
            break
          }
          if (!talk || left === 0) continue
          await Promise.all(
            outs.map(async (out, index) => {
              if (!out) return
              const member = round[index]!
              // The note writer reads a limited length from the start, so it gets only what is
              // new: the whole conversation would repeat a long first round in every note.
              const note = await consult(out.messages.slice(member.noted), NOTE)
              completions += 1
              if (!note) return
              member.note = note
              member.noted = out.messages.length
            }),
          )
        }
        const score = Math.max(0, ...progression)
        const shots = budget - left
        return { score, resolved: score >= 1, completions, progression, shots, stopped }
      } finally {
        await Promise.all(members.map(({ handle }) => surface.close(handle)))
      }
    },
    { scoring: 'final' },
  )
  return harnessScoredStrategy({
    ...strategy,
    driver(surface, task, opts, budget) {
      if (!(budget > size)) {
        throw new ValidationError(
          `board: ${size} members need a budget above ${size}, or nobody gets a second shot; got ${budget}`,
        )
      }
      return strategy.driver(surface, task, opts, budget)
    },
  })
}
