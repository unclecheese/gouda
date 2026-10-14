import { defineProject } from 'vitest/config'

export default defineProject({
  test: { name: 'preview', environment: 'node', include: ['test/**/*.test.ts', 'src/**/*.test.ts'] },
})
