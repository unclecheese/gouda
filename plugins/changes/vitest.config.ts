import { defineProject } from 'vitest/config'

export default defineProject({
  test: { name: 'changes', environment: 'node', testTimeout: 20_000, include: ['test/**/*.test.ts', 'src/**/*.test.ts'] },
})
