import { defineProject } from 'vitest/config'

export default defineProject({
  test: { name: 'api', environment: 'node', testTimeout: 30_000, include: ['test/**/*.test.ts', 'src/**/*.test.ts'], setupFiles: ['../workflows/test/round-trip.ts'] },
})
