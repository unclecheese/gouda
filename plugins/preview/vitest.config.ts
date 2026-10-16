import { defineProject } from 'vitest/config'

export default defineProject({
  test: { name: 'preview', environment: 'node', testTimeout: 30_000, include: ['test/**/*.test.ts', 'src/**/*.test.ts'] },
})
