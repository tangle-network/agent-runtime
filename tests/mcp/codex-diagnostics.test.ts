import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createCodexExecutionDiagnosticError,
  readCodexAuthRedactionText,
} from '../../src/mcp/codex-diagnostics'

describe('Codex failure diagnostics', () => {
  it('redacts credentials from the message, structured fields, and stored cause', () => {
    const secret = 'sk-cause-proof-1234567890'
    const codexHome = '/tmp/private-codex-home'
    const error = createCodexExecutionDiagnosticError({
      reason: `request failed: Bearer ${secret}`,
      exitCode: 1,
      killedBySignal: null,
      timedOut: false,
      durationMs: 12,
      stdout: JSON.stringify({ type: 'error', access_token: secret }),
      stderr: `auth path ${codexHome}; client_secret="${secret}"`,
      codexHome,
      redactionValues: [secret],
      cause: new Error(`provider rejected api_key=${secret}`),
    })

    const cause = error.cause as Error
    const serialized = JSON.stringify({
      message: error.message,
      reason: error.reason,
      diagnostic: error.diagnostic,
      cause: cause.stack,
    })
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain(codexHome)
    expect(serialized).toContain('<REDACTED_CREDENTIAL>')
    expect(serialized).toContain('<ISOLATED_CODEX_HOME>')
  })

  it('cuts credentials it does not know by value out of the text and keeps the words around them', () => {
    // Synthetic, and joined here so that no scanner takes this file for a leak.
    const secrets = [
      ['ghp', '_', 'a1B2c3D4e5F6g7H8i9J0'],
      ['AKIA', 'ABCDEFGH12345678'],
      ['xoxb', '-', '1234567890-abcdefghij'],
      ['CorrectHorse', 'BatteryStaple'],
      ['dXNlcjpw', 'YXNzd29yZA=='],
      ['eyJhbGciOiJI', '.', 'eyJzdWIiOiIx', '.', 'c2lnbmF0dXJl'],
      ['sk', '-', 'proof-1234567890-abcdef'],
    ].map((parts) => parts.join(''))
    const [github, aws, slack, password, basic, jwt, provider] = secrets
    const error = createCodexExecutionDiagnosticError({
      reason: `remote refused ${github}, then stopped`,
      exitCode: 1,
      killedBySignal: null,
      timedOut: false,
      durationMs: 12,
      stdout: `${JSON.stringify({ type: 'error', message: `no access with ${aws} today` })}\n`,
      stderr: [
        `slack said no to ${slack} twice`,
        `DB_PASSWORD=${password} was wrong`,
        `Authorization: Basic ${basic}`,
        `session ${jwt} expired`,
        `model refused ${provider} at once`,
        'exit: 401',
      ].join('\n'),
      codexHome: undefined,
      redactionValues: [],
      cause: new Error(`remote refused ${github}`),
    })

    const cause = (error.cause as Error).stack
    for (const secret of secrets) {
      expect(`${error.message}${cause}${JSON.stringify(error.diagnostic)}`).not.toContain(secret)
    }
    const cut = '<REDACTED_CREDENTIAL>'
    expect(error.reason).toBe(`remote refused ${cut}, then stopped`)
    expect(JSON.parse(error.diagnostic.stdout)).toEqual({
      type: 'error',
      message: `no access with ${cut} today`,
    })
    expect(error.diagnostic.stderr.split('\n')).toEqual([
      `slack said no to ${cut} twice`,
      `DB_PASSWORD=${cut} was wrong`,
      `Authorization: ${cut}`,
      `session ${cut} expired`,
      `model refused ${cut} at once`,
      'exit: 401',
    ])
  })

  it('refuses non-regular and oversized auth sources before reading them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-runtime-codex-auth-read-'))
    const oversized = join(root, 'oversized.json')
    writeFileSync(oversized, Buffer.alloc(1024 * 1024 + 1))
    try {
      await expect(readCodexAuthRedactionText(root)).rejects.toThrow(/regular file/)
      await expect(readCodexAuthRedactionText(oversized)).rejects.toThrow(/no larger than 1 MiB/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
