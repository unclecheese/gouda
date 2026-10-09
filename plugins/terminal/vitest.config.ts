import { defineProject } from 'vitest/config'

export default defineProject({
  test: { name: 'terminal', environment: 'node', testTimeout: 20_000, include: ['test/**/*.test.ts', 'src/**/*.test.ts'], setupFiles: ['../workflows/test/round-trip.ts'] },
})
