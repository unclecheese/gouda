// Every workflow a test reads goes through the parser, so each one is also checked as a round trip:
// writing what the parser read and reading it again must give the same definition back.
import { afterEach, expect, vi } from 'vitest'

const misses: string[] = []

vi.mock('../src/server/toml.ts', async (importOriginal) => {
  const toml = await importOriginal<typeof import('../src/server/toml.ts')>()
  return {
    ...toml,
    parseWorkflowToml(text: string, file: string) {
      const def = toml.parseWorkflowToml(text, file)
      try {
        expect(toml.parseWorkflowToml(toml.writeWorkflowToml(def), file)).toEqual(def)
      } catch (error) {
        misses.push(`${file}: ${(error as Error).message}`)
      }
      return def
    },
  }
})

afterEach(() => {
  expect(misses.splice(0), 'workflows that didn’t survive a round trip through the writer').toEqual([])
})
