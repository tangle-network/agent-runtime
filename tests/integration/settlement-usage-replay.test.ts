import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { expect, it } from 'vitest'
import { readSettleRecord, writeSettleRecord } from '../../src/durable/settle-record'
import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import { createSupervisor } from '../../src/runtime'
import { createBudgetPool } from '../../src/runtime/supervise/budget'
import { priceSubscriptionTurn } from '../../src/runtime/supervise/cost-estimate'
import { sumSpendFromEvents } from '../../src/runtime/supervise/recover-executors'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { terminalAccounting } from '../../src/runtime/supervise/supervisor-accounting'
import { zeroSpend } from '../../src/runtime/util'

// Preserved accounting records only: prompts, transcripts and outputs are excluded.
const fixtures = join(import.meta.dirname, '../fixtures/durable/settlement-usage')
it.each(['incomplete', 'partial', 'complete', 'undispatched'])(
  'settles preserved %s usage without changing its evidence or guessing missing receipts',
  async (name) => {
    const saved = JSON.parse(await readFile(join(fixtures, `${name}.json`), 'utf8'))
    const bytes = gunzipSync(await readFile(join(fixtures, `${name}.jsonl.gz`)))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(saved.projectionSha256)
    const dir = await mkdtemp(join(tmpdir(), 'settlement-replay-'))
    try {
      const path = join(dir, 'spawn-journal.jsonl')
      await writeFile(path, bytes)
      const journal = new FileSpawnJournal(path)
      const profile: AgentProfile = {
        name: 'requested-seat',
        harness: 'opencode',
        model: { default: 'requested-model', provider: 'requested-provider' },
      }
      const result = await terminalAccounting(journal, saved.runId, saved.spentTotal.ms, profile)
      if (name === 'incomplete') {
        expect(result.spentTotal.tokens.input).toBe(616_624_623)
        expect(result.spentTotal.iterations).toBe(0)
        // Admission must still charge the unfinished reservations conservatively.
        expect(
          sumSpendFromEvents((await journal.loadTree(saved.runId))!).childWork.tokens.input,
        ).toBeGreaterThan(result.spentTotal.tokens.input)
      } else expect(result.spentTotal).toEqual(saved.spentTotal)
      expect(result.providerModel).toMatchObject(saved.providerModel)
      expect(result.spentTotal.tokensKnown).toBe(saved.spentTotal.tokensKnown)
      expect(result.usage.tokens).toEqual({
        status: name === 'complete' ? 'known' : name === 'undispatched' ? 'unknown' : 'lower-bound',
        input: name === 'undispatched' ? null : result.spentTotal.tokens.input,
        output: name === 'undispatched' ? null : result.spentTotal.tokens.output,
        unknownAttempts:
          name === 'complete' ? 0 : name === 'partial' ? 1 : name === 'undispatched' ? 61 : null,
      })
      expect(result.usage.requestedModel).toEqual({
        id: 'requested-model',
        harness: 'opencode',
        provider: 'requested-provider',
      })
      expect(result.usage.observedModels).toEqual(saved.providerModel.models)
      if (name !== 'complete')
        expect(result.gaps.some((gap) => gap.channels.includes('tokens'))).toBe(true)
      await writeSettleRecord(dir, {
        kind: 'no-winner',
        tree: { root: saved.runId, nodes: [] },
        ...result,
        usage: undefined,
      })
      expect((await readSettleRecord(dir))?.spentTotal).toEqual(result.spentTotal)
      expect(
        (await readSettleRecord(dir, { usage: true, requestedProfile: profile }))?.usage,
      ).toEqual(result.usage)
      expect((await readSettleRecord(dir))?.usage).toBeUndefined()
      // What the old writer sealed stays readable, and a recount replaces it: the incomplete run's
      // two unfinished drivers were sealed at their whole budget, in tokens and iterations alike.
      const old = JSON.stringify({
        kind: 'no-winner',
        tree: { root: saved.runId, nodes: [] },
        spentTotal: saved.spentTotal,
      })
      await writeFile(join(dir, 'result.json'), old)
      expect((await readSettleRecord(dir))?.spentTotal).toEqual(saved.spentTotal)
      expect(await readSettleRecord(dir, { recount: true })).toMatchObject({
        spentTotal: result.spentTotal,
        spentSplit: result.spentSplit,
        spendGaps: result.gaps,
      })
      expect(await readFile(join(dir, 'result.json'), 'utf8')).toBe(old)
      await expect(writeSettleRecord(dir, result)).rejects.toThrow('already exists')
      expect(await readFile(path)).toEqual(bytes)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)

it('counts a journal that was cut after the run settled as a floor, and names what is gone', async () => {
  const { runId } = JSON.parse(await readFile(join(fixtures, 'complete.json'), 'utf8'))
  const lines = gunzipSync(await readFile(join(fixtures, 'complete.jsonl.gz')))
    .toString('utf8')
    .trimEnd()
    .split('\n')
  const worker = `${runId}:s2`
  const withoutWorker = lines.flatMap((line) => {
    const record = JSON.parse(line)
    if (record.event?.id === worker) return []
    if (record.events === undefined) return [line]
    const events = record.events.filter((event: { id: string }) => event.id !== worker)
    return events.length === 0 ? [] : [JSON.stringify({ ...record, events })]
  })
  const rootTurn = lines.findIndex((line) => {
    const { event } = JSON.parse(line)
    return event?.kind === 'metered' && event.id === runId && event.spend.tokens.input === 154_060
  })
  const dir = await mkdtemp(join(tmpdir(), 'settlement-cut-'))
  try {
    const path = join(dir, 'spawn-journal.jsonl')
    await writeFile(path, `${lines.join('\n')}\n`)
    const settled = await terminalAccounting(new FileSpawnJournal(path), runId, 0)
    const { tree, spentTotal, spentSplit } = settled
    const record = { kind: 'no-winner', tree, spentTotal, spentSplit }
    const recount = async (sealed: object, kept: string[]) => {
      await writeFile(join(dir, 'result.json'), JSON.stringify(sealed))
      await writeFile(path, `${kept.join('\n')}\n`)
      const result = await readSettleRecord(dir, { recount: true })
      const missing = (result?.spendGaps ?? []).filter((gap) => gap.channels.includes('tokens'))
      return [
        result?.spentTotal.tokens.input,
        result?.spentTotal.tokensKnown,
        result?.usage?.tokens.status,
        missing.map((gap) => gap.id),
      ]
    }
    expect(await recount(record, lines)).toEqual([1_121_216, true, 'known', []])
    // The root's last turn and its empty correction are the last two lines.
    const cut = lines.slice(0, -2)
    const cutFloor = [263_033, false, 'lower-bound', [runId]]
    expect(await recount(record, cut)).toEqual(cutFloor)
    expect(await recount({ ...record, spentSplit: undefined }, cut)).toEqual(cutFloor)
    const damaged = lines.filter((_line, index) => index !== rootTurn)
    expect(await recount(record, damaged)).toEqual([967_156, false, 'lower-bound', [runId]])
    expect(await recount(record, withoutWorker)).toEqual([
      1_085_169,
      false,
      'lower-bound',
      [worker],
    ])
    // Before 7.0.0 a total could hold unused budgets. Counting fewer than that loses nothing.
    const inflated = {
      ...record,
      spentSplit: undefined,
      spentTotal: { ...spentTotal, tokens: { input: 9_000_000, output: 0 }, tokensKnown: false },
    }
    expect(await recount(inflated, lines)).toEqual([1_121_216, true, 'known', []])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it.each([
  { lost: '$0.40', correction: { usd: 0.4 }, sealed: { usd: 0.46, usdKnown: true } },
  { lost: 'no price', correction: { usdKnown: false }, sealed: { usd: 0.06, usdKnown: false } },
])('counts dollars, not tokens, as a floor when a cut lost only $lost', async (row) => {
  const dir = await mkdtemp(join(tmpdir(), 'settlement-dollars-'))
  try {
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          await scope.meter({ ...zeroSpend(), tokens: { input: 50, output: 5 }, usd: 0.06 })
          await scope.meter({ ...zeroSpend(), ...row.correction })
          return 'done'
        },
      },
      null,
      { ...createFileRunContext(dir), resume: false, runId: 'dollars', budget: {} },
    )
    expect(result.spentTotal).toMatchObject({
      usd: expect.closeTo(row.sealed.usd, 8),
      usdKnown: row.sealed.usdKnown,
    })
    await writeSettleRecord(dir, result)
    const path = join(dir, 'spawn-journal.jsonl')
    const lines = (await readFile(path, 'utf8')).trimEnd().split('\n')
    const metered = lines.map((line) => JSON.parse(line).event?.kind === 'metered')
    expect(metered.filter(Boolean)).toHaveLength(2)
    const last = metered.lastIndexOf(true)
    await writeFile(path, `${lines.filter((_line, index) => index !== last).join('\n')}\n`)
    const counted = await readSettleRecord(dir, { recount: true })
    expect(counted).toMatchObject({
      spentTotal: { tokens: { input: 50 }, tokensKnown: true, usd: 0.06, usdKnown: false },
      spendGaps: [{ id: 'dollars', kind: 'unreported', channels: ['usd'] }],
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('refuses a malformed receipt on the real journal-to-settlement path', async () => {
  const saved = JSON.parse(await readFile(join(fixtures, 'complete.json'), 'utf8'))
  const bytes = gunzipSync(await readFile(join(fixtures, 'complete.jsonl.gz')))
  const records = bytes
    .toString('utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const meter = records.find(
    (record) => record.event?.kind === 'metered' && record.event.spend.tokens.input > 0,
  )
  const dir = await mkdtemp(join(tmpdir(), 'settlement-invalid-'))
  try {
    const valid = { ...meter.event.spend.tokens }
    for (const tokens of [
      { ...valid, input: -1 },
      { ...valid, input: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, input: 0 },
      { ...valid, input: undefined },
      { ...valid, output: undefined },
      {},
      { ...valid, input: 1.5 },
      { input: 1, output: 1, cacheRead: 2 },
    ]) {
      meter.event.spend.tokens = tokens
      await writeFile(
        join(dir, 'spawn-journal.jsonl'),
        `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
      )
      await expect(
        terminalAccounting(new FileSpawnJournal(join(dir, 'spawn-journal.jsonl')), saved.runId, 0),
      ).rejects.toThrow(/tokens/)
    }
    meter.event.spend.tokens = { ...valid, tokensKnown: false }
    await writeFile(
      join(dir, 'spawn-journal.jsonl'),
      `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    )
    const unknown = await terminalAccounting(
      new FileSpawnJournal(join(dir, 'spawn-journal.jsonl')),
      saved.runId,
      0,
    )
    expect(unknown.spentTotal.tokensKnown).toBe(false)
    expect(unknown.gaps.some((gap) => gap.channels.includes('tokens'))).toBe(true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it.each([
  ['partial-subscription.jsonl', 102, 0, 7],
  ['unclassified-cache-subscription.jsonl', 430, 82, 21],
] as const)(
  'restores unpriced subscription usage from %s',
  async (fixture, reasoning, output, count) => {
    const bytes = await readFile(join(fixtures, fixture))
    const { root } = JSON.parse(bytes.toString().split('\n', 1)[0])
    const dir = await mkdtemp(join(tmpdir(), 'subscription-restore-'))
    try {
      const path = join(dir, 'spawn-journal.jsonl')
      await writeFile(path, bytes)
      const journal = new FileSpawnJournal(path)
      const events = await journal.loadTree(root)
      if (!events) throw new Error('Retained journal did not load')
      const { driverInference: committed } = sumSpendFromEvents(events)
      const rows = committed.subscriptionTurns ?? []
      const partial = rows.find(
        (row) => row.reasoningOutputTokens === reasoning && row.tokens.output === output,
      )
      if (!partial) throw new Error('Missing retained terminal remainder')
      expect(rows).toHaveLength(count)
      const limits = { maxUsd: 1, maxTokens: 1_000_000 }
      const restore = () => createBudgetPool(limits, 0, { committed }).readout()
      expect(restore()).toMatchObject({ usdKnown: false, usdLeft: 0 })
      if (fixture === 'partial-subscription.jsonl') expect(restore().tokensKnown).toBe(false)
      const priced = priceSubscriptionTurn(
        partial.model,
        partial.modelSource,
        partial.tokens,
        partial.reasoningOutputTokens,
        partial.granularity,
      )
      expect(priced.tokens).toEqual(partial.tokens)
      expect(priced.reasoningOutputTokens).toBeUndefined()
      expect(priced.usd).toBeUndefined()
      expect(await readFile(path)).toEqual(bytes)

      for (const invalid of [
        { ...partial, tokens: { input: 0, output: partial.tokens.output } },
        { ...partial, usd: 0.01 },
        { ...partial, granularity: 'request' as const },
        { ...partial, reasoningOutputTokens: -1 },
      ]) {
        const changed = { ...committed, subscriptionTurns: [invalid] }
        expect(() => createBudgetPool(limits, 0, { committed: changed })).toThrow(/reasoning/)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)
