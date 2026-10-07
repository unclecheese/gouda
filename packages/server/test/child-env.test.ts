import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { findOnPath, scrubbedEnv } from '../src/child-env.ts'

test("a child process never sees the service's secrets", () => {
  const env = scrubbedEnv({ PATH: '/bin', HOME: '/Users/me', GOUDA_DATA_KEY: 'k', GOUDA_TOKEN: 't', GITHUB_TOKEN: 'g', GH_TOKEN: 'h' })
  expect(env).toEqual({ PATH: '/bin', HOME: '/Users/me' })
})

test('a command resolves on the PATH, and a path with a slash resolves only if it exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gouda-path-'))
  const tool = join(dir, 'tool')
  writeFileSync(tool, '#!/bin/sh\n')
  chmodSync(tool, 0o755)
  expect(findOnPath('tool', { PATH: `/nowhere:${dir}` })).toBe(tool)
  expect(findOnPath('missing', { PATH: dir })).toBeNull()
  expect(findOnPath(tool, {})).toBe(tool)
  expect(findOnPath(join(dir, 'gone'), {})).toBeNull()
})
