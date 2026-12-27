/**
 * `rawTraceDistiller` points the coding-agent proposer at the run-trace files on
 * disk instead of pre-summarizing a generation's failures.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { rawTraceDistiller } from './raw-trace-distiller'

/** Minimal shape the factory reads — cast once to the analyzeGeneration input. */
type AnalyzeInput = Parameters<ReturnType<typeof rawTraceDistiller>>[0]

/** Write `<campaignDir>/<sanitizedCellId>/{spans.jsonl,cached-result.json}` the way
 *  agent-eval's campaign executor does. */
function writeCellTrace(
  campaignDir: string,
  cellId: string,
  opts: { spans: string; result: unknown },
): { spansPath: string } {
  const cellDir = join(campaignDir, cellId.replace(/[^a-zA-Z0-9_-]/g, '_'))
  mkdirSync(cellDir, { recursive: true })
  const spansPath = join(cellDir, 'spans.jsonl')
  writeFileSync(spansPath, opts.spans)
  writeFileSync(join(cellDir, 'cached-result.json'), JSON.stringify(opts.result))
  return { spansPath }
}

describe('rawTraceDistiller', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'raw-trace-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('uses input.runDir when no override is given and resolves relative dirs to absolute', async () => {
    const genRoot = join(root, 'gen-3')
    const candDir = join(genRoot, 'candidate-0')
    const c = writeCellTrace(candDir, 's:0', {
      spans: '{"error":"boom"}\n',
      result: { composite: 0 },
    })
    const input = {
      generation: 3,
      runDir: genRoot,
      candidates: [
        {
          surfaceHash: 'h',
          composite: 0,
          campaign: {
            runDir: candDir,
            cells: [{ cellId: 's:0', scenarioId: 's', judgeScores: { j: { composite: 0 } } }],
          },
        },
      ],
      history: [],
    } as unknown as AnalyzeInput

    const findings = await rawTraceDistiller()(input)
    expect(JSON.stringify(findings)).toContain(resolve(c.spansPath))
  })

  it('keeps an unscored candidate explicit instead of treating it as zero', async () => {
    const genRoot = join(root, 'gen-unscored')
    const candidateDir = join(genRoot, 'candidate-0')
    const scoredDir = join(genRoot, 'candidate-1')
    writeCellTrace(candidateDir, 'failed:0', {
      spans: '{"error":"score unavailable"}\n',
      result: { composite: null },
    })
    writeCellTrace(scoredDir, 'scored:0', {
      spans: '{"error":"low score"}\n',
      result: { composite: 0.3 },
    })
    const input = {
      generation: 1,
      runDir: genRoot,
      candidates: [
        {
          surfaceHash: 'unscored',
          composite: null,
          campaign: {
            runDir: candidateDir,
            cells: [
              {
                cellId: 'failed:0',
                scenarioId: 'failed',
                error: 'score unavailable',
                judgeScores: {},
              },
            ],
          },
        },
        {
          surfaceHash: 'scored',
          composite: 0.3,
          campaign: {
            runDir: scoredDir,
            cells: [
              {
                cellId: 'scored:0',
                scenarioId: 'scored',
                judgeScores: { quality: { composite: 0.3 } },
              },
            ],
          },
        },
      ],
      history: [],
    } as unknown as AnalyzeInput

    const findings = await rawTraceDistiller()(input)
    const candidate = findings.find((finding) => finding.subject === 'unscored')!
    expect(String(candidate.claim)).toContain('has no aggregate score')
    expect((candidate.metadata as { composite: number | null }).composite).toBeNull()
    expect(
      findings.flatMap((finding) =>
        finding.subject === 'scored' || finding.subject === 'unscored' ? [finding.subject] : [],
      ),
    ).toEqual(['scored', 'unscored'])
  })

  it('emits the default raw-trace instruction (not []) when the fallback seed is EMPTY on a clean generation', async () => {
    // The runner passes findings:[] as the seed, so fallbackFindings is []. An
    // empty fallback must NOT wipe the steering context to nothing — it must fall
    // through to the default raw-trace instruction so the meta-harness discipline
    // (and the agenticGenerator diagnosis-evidence gate keyed on the
    // `raw-trace-context` area) stays armed for the next generation.
    const input = {
      generation: 0,
      runDir: join(root, 'gen-0'),
      candidates: [
        {
          surfaceHash: 'perfect',
          composite: 1,
          campaign: {
            runDir: join(root, 'gen-0', 'candidate-0'),
            cells: [{ cellId: 's:0', scenarioId: 's', judgeScores: { j: { composite: 1 } } }],
          },
        },
      ],
      history: [],
    } as unknown as AnalyzeInput

    const findings = await rawTraceDistiller({ fallbackFindings: [] })(input)
    expect(findings).toHaveLength(1)
    expect((findings[0] as unknown as { area: string }).area).toBe('raw-trace-context')
    expect(findings[0]!.proposal_origin).toBe('search')
  })
})
