import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// A run of ceilings.case.ts alone, reported by the gate reporter (tests/gate-test-run-reporter.test.ts).
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    include: ['ceilings.case.ts'],
    reporters: [fileURLToPath(new URL('../../helpers/gate-test-run-reporter.ts', import.meta.url))],
  },
})
