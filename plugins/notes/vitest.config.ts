import { defineProject } from 'vitest/config'

export default defineProject({
  test: { name: 'notes', environment: 'node', testTimeout: 30_000, include: ['test/**/*.test.ts', 'src/**/*.test.ts'] },
})
