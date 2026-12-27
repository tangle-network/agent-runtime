/**
 *
 * The SUB-AGENT tool names a coding harness publishes to its OWN model, by harness — the family
 * that starts, drives, and stops a child agent. It is deliberately not every tool a harness
 * publishes: a harness's file, shell, and search tools are a much larger and faster-moving set,
 * and the runtime publishes nothing that could be confused for one.
 *
 * A harness mounts an MCP server's tools under a prefix built from the server name
 * (`agent-runtime-coordination_spawn_worker`), so a runtime tool and a harness tool never collide
 * on the wire. The collision this registry exists to prevent is in PROSE. A prompt, a skill, or an
 * authored profile names a tool by its bare word, and a bare word the harness also publishes
 * resolves to the HARNESS's tool. The runtime then never sees the call: no journal row, no budget
 * reservation from the conserved pool, no grade — while a real agent runs and spends real tokens.
 * The sub-agent family is exactly where that confusion is possible, because it is the family the
 * coordination verbs duplicate.
 *
 * This is a list of names the runtime must AVOID, not a behavior switch. Nothing consults it on a
 * hot path, an entry disables no harness feature, and adding a harness only widens what the guard
 * refuses to publish. `tests/kernel/harness-native-tools.test.ts` reads it against every tool list
 * the runtime's own MCP builders produce, and `tests/kernel/skill-tool-names.test.ts` reads it
 * against the shipped skills, which are the prompt text that carries a bare name to a model.
 *
 * The lists live on the registry rows (`events.subagentTools`), each with its source. A row with no
 * sourced list says `null` — {@link harnessNativeToolNames} reports `undefined` for it rather than an
 * empty list, so "we have not looked" never reads as "it publishes nothing".
 *
 * @module
 */
import type { HarnessType } from '@tangle-network/agent-interface'
import {
  type AgentHarnessId,
  HARNESS_ROWS,
  type HarnessRow,
} from '@tangle-network/cli-agent-registry/harness-contracts'

/**
 * Sourced native sub-agent tool names, read from each registry row's `events.subagentTools`. A row
 * whose list is `null` has none sourced, which is a different fact from an empty list.
 */
const harnessNativeTools: Partial<Record<AgentHarnessId, ReadonlyArray<string>>> =
  Object.fromEntries(
    Object.values(HARNESS_ROWS).flatMap((row: HarnessRow) =>
      row.events.subagentTools === null ? [] : [[row.names.id, row.events.subagentTools]],
    ),
  )

/** The harnesses with a sourced native tool list. */
const sourcedHarnesses = Object.keys(harnessNativeTools) as ReadonlyArray<AgentHarnessId>

/**
 * The tool names `harness` publishes natively, or `undefined` when no list has been sourced for it.
 * The two are different facts and a caller must not read one as the other.
 */
export function harnessNativeToolNames(harness: HarnessType): ReadonlyArray<string> | undefined {
  return (harnessNativeTools as Partial<Record<string, ReadonlyArray<string>>>)[harness]
}

/**
 * The sourced harnesses that publish `name` natively — empty when the name is clear of all of them.
 *
 * The comparison folds case. A model resolving a bare word out of a prompt does not hold the
 * harness's exact casing, so `task` and `Task` are one collision, not two distinct names.
 */
export function collidesWithHarnessNativeTool(name: string): ReadonlyArray<AgentHarnessId> {
  const wanted = name.toLowerCase()
  return sourcedHarnesses.filter((harness) =>
    (harnessNativeTools[harness] ?? []).some((native) => native.toLowerCase() === wanted),
  )
}
