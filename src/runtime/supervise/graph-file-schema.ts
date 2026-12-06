import { z } from 'zod'
import { resolveJsonPointer } from '../../mcp/tools/coordination-map-routing'
import type { RouteWhen } from '../../mcp/tools/coordination-route-contracts'
import { routeTestHolds } from '../../mcp/tools/coordination-route-match'
import { validateIsolatedCheckOutputs } from '../isolated-checker-outputs'
import { portableContinuationPolicySchema } from './continuation-data'

const scalar = z.union([z.string(), z.number().finite(), z.boolean(), z.null()])
const threshold = z.number().finite()
const pointer = z.string().regex(/^(?:\/(?:[^~]|~[01])*)*$/)
const node = z.string().min(1).optional()
const describe = z.string().optional()
// A pointer selection takes any one test; a threshold holds only over a finite number.
const selected = { node, pointer }
const pointerEquals = z.strictObject({ ...selected, equals: scalar })
const pointerIn = z.strictObject({ ...selected, in: z.array(scalar) })
const pointerExists = z.strictObject({ ...selected, exists: z.boolean() })
const pointerGt = z.strictObject({ ...selected, gt: threshold })
const pointerGte = z.strictObject({ ...selected, gte: threshold })
const pointerLt = z.strictObject({ ...selected, lt: threshold })
const pointerLte = z.strictObject({ ...selected, lte: threshold })
const pointerMatch = z.union([
  pointerEquals,
  pointerIn,
  pointerExists,
  pointerGt,
  pointerGte,
  pointerLt,
  pointerLte,
])
// A counter is always a number that exists, so it takes every test but `exists`.
const counted = { node, counter: z.literal('settles') }
const counterMatch = z.union([
  z.strictObject({ ...counted, equals: scalar }),
  z.strictObject({ ...counted, in: z.array(scalar) }),
  z.strictObject({ ...counted, gt: threshold }),
  z.strictObject({ ...counted, gte: threshold }),
  z.strictObject({ ...counted, lt: threshold }),
  z.strictObject({ ...counted, lte: threshold }),
])
const match = z.union([pointerMatch, counterMatch])

/** A routes edge's condition: pointer and counter matches, as data; no executable expression. */
export const graphRouteWhenSchema = z.union([match, z.strictObject({ all: z.array(match).min(1) })])

/** The final check's condition. It reads settled results only: the run that a counter counts is
 *  over when the check runs. */
export const graphCheckWhenSchema = z.union([
  pointerMatch,
  z.strictObject({ all: z.array(pointerMatch).min(1) }),
])

/** A routes edge's seeded draw: a uniform choice among the list at `pointer`. The seed is a
 *  32-bit integer, or a whole `${trigger.<name>}` slot a stored graph keeps until
 *  `graphFromStored` binds it per run, so one design's digest covers every seed it runs under. */
export const graphRouteDrawSchema = z.strictObject({
  node,
  pointer,
  seed: z.union([
    z.number().int().min(0).max(0xffffffff),
    z.string().regex(/^\$\{trigger\.[^{}]+\}$/),
  ]),
})

const parameter = z.strictObject({
  default: z.unknown().optional(),
  type: z.enum(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']).optional(),
})
const command = z.strictObject({
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().optional(),
})
const nonnegativeInteger = z.number().int().nonnegative()
const graphBudget = z.strictObject({
  maxIterations: nonnegativeInteger.optional(),
  maxTokens: nonnegativeInteger.optional(),
  maxUsd: z.number().finite().nonnegative().optional(),
  deadlineMs: nonnegativeInteger.optional(),
  resources: z
    .record(z.string(), z.strictObject({ unit: z.string().min(1), limit: nonnegativeInteger }))
    .optional(),
})

/** A node's own reservation: any subset of a budget, merged over the per-worker default. */
export const graphNodeBudgetSchema = graphBudget.partial()

/** Peer mail limits as data. Each is a named setting; `0` or absent leaves it unlimited. */
export const graphPeerMailSchema = z.strictObject({
  limits: z
    .strictObject({
      maxSentPerWorker: nonnegativeInteger.optional(),
      maxInboxPerWorker: nonnegativeInteger.optional(),
      maxInboxBytesPerWorker: nonnegativeInteger.optional(),
      maxThreadDepth: nonnegativeInteger.optional(),
      maxBodyBytes: nonnegativeInteger.optional(),
      maxSubjectBytes: nonnegativeInteger.optional(),
    })
    .optional(),
})

/** Portable provider selection; credentials and concrete connection IDs belong to the host. */
export const graphFileNeedSchema = z.union([
  z.string().trim().min(1),
  z.strictObject({
    provider: z.string().trim().min(1),
    account: z.string().trim().min(1).optional(),
    capabilities: z.array(z.string().trim().min(1)).min(1),
    alias: z.string().trim().min(1).optional(),
  }),
])

/** A check node's command: no model, no seat. Params substitute as elsewhere. */
export const graphCheckNodeSchema = z.strictObject({
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().optional(),
  environment: z.string().min(1).optional(),
  egress: z.array(z.string().min(1)).optional(),
  runtime: z.enum(['docker', 'firecracker']).optional(),
  secrets: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).optional(),
  outputs: z.unknown().transform(validateIsolatedCheckOutputs).optional(),
  resources: z
    .strictObject({
      cpuCores: z.number().positive().optional(),
      memoryMB: z.number().int().positive().optional(),
      diskGB: z.number().positive().optional(),
    })
    .optional(),
})

/** A node that memoizes through the run's derivation ledger (`GraphNodeDerive`). Only the
 *  graph's own nodes declare it, never a node of a graph a maps edge runs per item. */
export const graphNodeDeriveSchema = z.strictObject({
  code: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .optional(),
  salt: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  freshness: z
    .unknown()
    .refine((value) => value !== undefined && value !== null, 'freshness must be a JSON value')
    .optional(),
})

/** How many copies a node with `replicas` stands for, once its parameter is bound. */
export const graphFileReplicasSchema = z.number().int().positive()

/**
 * One authored node once the file's macros are expanded (`graph-file-macros.ts` replaces every
 * `replicas` and `call` first). An agent node carries `profile`, `seat` and `needs`; a check node
 * carries `check`.
 */
export const graphFileNodeSchema = z.strictObject({
  id: z.string().min(1),
  profile: z.record(z.string(), z.unknown()).optional(),
  seat: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  needs: z.array(graphFileNeedSchema).optional(),
  check: graphCheckNodeSchema.optional(),
  budget: graphNodeBudgetSchema.optional(),
  derive: graphNodeDeriveSchema.optional(),
})

const graphFileEntrySchema = z
  .array(
    z.union([z.string().min(1), z.strictObject({ node: z.string().min(1), task: z.unknown() })]),
  )
  .min(1)

/** The graph a maps edge runs per item, as authored: a topology with no budget and no check of
 *  its own. A file writes it inline or names one of its `graphs` (`graph: { ref: <name> }`). */
export const graphFileSubgraphSchema = z.strictObject({
  nodes: z.array(graphFileNodeSchema).min(1),
  entry: graphFileEntrySchema.optional(),
  edges: z.array(z.record(z.string(), z.unknown())),
  perWorker: graphBudget.optional(),
})

/** Authoring envelope. Canonical profiles and topology are validated by their existing owners. */
export const graphFileSchema = z.strictObject({
  digest: z.string().min(1).optional(),
  graph: z.string().min(1).optional(),
  describe,
  params: z.record(z.string().min(1), parameter).optional(),
  nodes: z.array(graphFileNodeSchema).min(1),
  workspace: z.enum(['cwd', 'fresh']).optional(),
  continuation: portableContinuationPolicySchema.optional(),
  entry: graphFileEntrySchema.optional(),
  edges: z.array(z.record(z.string(), z.unknown())),
  gates: z.array(z.unknown()).optional(),
  budget: graphBudget,
  perWorker: graphBudget.optional(),
  peerMail: graphPeerMailSchema.optional(),
  check: z
    .union([
      pointerEquals.extend({ describe }),
      pointerIn.extend({ describe }),
      pointerExists.extend({ describe }),
      pointerGt.extend({ describe }),
      pointerGte.extend({ describe }),
      pointerLt.extend({ describe }),
      pointerLte.extend({ describe }),
      z.strictObject({ describe, all: z.array(pointerMatch).min(1) }),
      z.strictObject({ describe, command }),
    ])
    .optional(),
  deliverable: z
    .strictObject({
      describe,
      checkRef: z.string().min(1),
      requireSubmission: z.boolean().optional(),
      command: command.optional(),
      when: graphCheckWhenSchema.optional(),
    })
    .optional(),
  on: z.unknown().optional(),
})

// Checks built from a stored deliverable's data (`checkRef`, `when`, `command`). That data is
// their identity; their source text is whatever the bundler emitted.
const storedChecks = new WeakSet<object>()

/** Mark a check built from stored deliverable data. @internal */
export function storedGraphCheck<T extends object>(check: T): T {
  storedChecks.add(check)
  return check
}

/** Whether a check was built from stored deliverable data, not supplied by a caller. @internal */
export function isStoredGraphCheck(check: unknown): boolean {
  return typeof check === 'function' && storedChecks.has(check)
}

/** Judge the flow's terminal-output map with RouteWhen's own JSON-pointer semantics. A counter
 *  has nothing to count here, so a condition that names one never holds. */
export function checkGraphRoute(when: RouteWhen, output: unknown): boolean {
  return ('all' in when ? when.all : [when]).every((condition) => {
    if ('counter' in condition) return false
    let document = output
    if (condition.node !== undefined) {
      if (!output || typeof output !== 'object' || !Object.hasOwn(output, condition.node))
        return false
      document = (output as Record<string, unknown>)[condition.node]
    }
    return routeTestHolds(condition, resolveJsonPointer(document, condition.pointer))
  })
}
