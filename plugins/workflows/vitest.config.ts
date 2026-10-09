import { defineProject } from 'vitest/config'

export default defineProject({
  test: { name: 'workflows', environment: 'node', testTimeout: 30_000, include: ['test/**/*.test.ts', 'src/**/*.test.ts'], setupFiles: ['test/round-trip.ts'] },
})
