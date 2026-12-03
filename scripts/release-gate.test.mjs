// The release proof binds a tag to one release:check receipt. These rows are real beelink-gate receipts, trimmed to
// the fields the rule reads (the repository is public): 12.0.4's proof, gated detached once its head contained main,
// and a --branch gate, which tests its head exactly however main has moved since.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'

import { releaseReceipt } from './release-gate.mjs'

const row = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))

test('a detached receipt whose head already contained main proves that head', () => {
  const receipt = row('release-receipt-12.0.4.json')
  assert.equal(releaseReceipt([receipt], receipt.sha).gate_id, receipt.gate_id)
})

// #2936's --branch gate, red because its tree still carried the published 12.0.4: the shape is real, the exit is not a pass.
test('a --branch receipt proves its head exactly, so main may move after the gate', () => {
  const receipt = row('release-receipt-branch.json')
  assert.equal(receipt.checkout, 'branch')
  assert.equal(receipt.merge, 'exact')
  assert.throws(() => releaseReceipt([receipt], receipt.sha), /no successful/)
  const passed = { ...receipt, exit: 0 }
  assert.equal(releaseReceipt([passed], passed.sha).gate_id, passed.gate_id)
})

test('a receipt that tested the head merged with a newer main proves nothing about the head', () => {
  const receipt = row('release-receipt-12.0.4.json')
  const merged = { ...receipt, merge: 'merged', tested_sha: 'f'.repeat(40) }
  assert.throws(() => releaseReceipt([merged], receipt.sha), /tested a different commit/)
})
