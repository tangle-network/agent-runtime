// The release proof binds a tag to a release:check receipt for every part. These rows are real beelink-gate receipts, trimmed to
// the fields the rule reads (the repository is public): 12.0.4's proof, gated detached once its head contained main,
// and a --branch gate, which tests its head exactly however main has moved since.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'

import { releaseReceipt } from './release-gate.mjs'

const row = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))

test('a detached receipt whose head already contained main proves that head', () => {
  const receipt = row('release-receipt-12.0.4.json')
  assert.equal(releaseReceipt([receipt], receipt.sha, 'suite').gate_id, receipt.gate_id)
})

// #2936's --branch gate, red because its tree still carried the published 12.0.4: the shape is real, the exit is not a pass.
test('a --branch receipt proves its head exactly, so main may move after the gate', () => {
  const receipt = row('release-receipt-branch.json')
  assert.equal(receipt.checkout, 'branch')
  assert.equal(receipt.merge, 'exact')
  assert.throws(() => releaseReceipt([receipt], receipt.sha, 'suite'), /no successful/)
  const passed = { ...receipt, exit: 0 }
  assert.equal(releaseReceipt([passed], passed.sha, 'suite').gate_id, passed.gate_id)
})

test('a receipt that tested the head merged with a newer main proves nothing about the head', () => {
  const receipt = row('release-receipt-12.0.4.json')
  const merged = { ...receipt, merge: 'merged', tested_sha: 'f'.repeat(40) }
  assert.throws(() => releaseReceipt([merged], receipt.sha, 'suite'), /tested a different commit/)
})

// A real Sandbox receipt (the quiet-box replay run on 8bcd8553, 15 Dec), trimmed to the fields the rule reads. Its
// command was a single test file, so each case states the release command; every other field is the run's own. A Sandbox
// row has no timed_out, watchdog or checkout field: a run that timed out or was lost has exit "NO RESULT", and its
// verdict says whether every selected file passed.
const sandbox = () => ({ ...row('release-receipt-sandbox.json'), command: 'pnpm run release:check' })

test('a passing Sandbox receipt that tested the head exactly proves that head', () => {
  const receipt = sandbox()
  assert.equal(receipt.host, 'sandbox')
  assert.equal(releaseReceipt([receipt], receipt.sha, 'suite').gate_id, receipt.gate_id)
})

test('a Sandbox receipt that did not pass proves nothing', () => {
  const receipt = sandbox()
  for (const failed of [{ exit: 1 }, { exit: 'NO RESULT' }, { verdict: 'deferred' }, { deferred: ['tests/a.test.ts'] },
    { timed_out: true }, { watchdog: true }, { placement: 'beelink1' }, { gate_id: 'beelink1-' + 'a'.repeat(32) },
    { mode: 'no-install' }, { class: 'heavy' }, { command: 'pnpm test' }])
    assert.throws(() => releaseReceipt([{ ...receipt, ...failed }], receipt.sha, 'suite'), /no successful/, JSON.stringify(failed))
})

test('a Sandbox receipt that tested another commit proves nothing about the head', () => {
  const receipt = sandbox()
  assert.throws(() => releaseReceipt([{ ...receipt, tested_sha: 'f'.repeat(40) }], receipt.sha, 'suite'), /tested a different commit/)
  assert.throws(() => releaseReceipt([{ ...receipt, merge: 'merged' }], receipt.sha, 'suite'), /tested a different commit/)
})

test('a host other than the two Beelinks and the Sandbox proves nothing', () => {
  const receipt = { ...sandbox(), host: 'drew-gtr-pro', gate_id: 'drew-gtr-pro-' + 'a'.repeat(32) }
  assert.throws(() => releaseReceipt([receipt], receipt.sha, 'suite'), /no successful/)
})
